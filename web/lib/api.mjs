// The HTTP JSON API (/api/*), independent of any UI. server.mjs mounts it next to the
// static UI; tests mount it on an ephemeral port with fake dependencies.
// Endpoint reference: ARCHITECTURE.md → "HTTP API".
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { HttpError, readJsonBody } from './http.mjs';
import { clampLines, findSession, resolveHost, sleep as defaultSleep, validateInputData, validateKey, validateSendText, validateTitle } from './util.mjs';
import { answerSteps, codexPatchPreview, finalPick, questionsText, screenPromptParser, screenShowsPrompt, validateAnswer } from './questions.mjs';
import { resolveAllowedDir, validateSpawnRequest } from './spawn.mjs';
import {
  fetchPeerHost as defaultFetchPeerHost,
  proxyToPeer as defaultProxyToPeer,
  streamToPeer as defaultStreamToPeer,
  streamFromPeer as defaultStreamFromPeer,
} from './peers.mjs';
import { createSnapshot } from './snapshot.mjs';
import { overmindChanges } from './events.mjs';
import { readFileTail } from './watch.mjs';
import { DISABLED_GROUPS } from './grouping.mjs';
import { checkInboxSettings } from './inbox.mjs';
import { DEFAULT_MODELS, slackSpawn, spawnRoots } from './config.mjs';
import { parseNameOutput } from './autoname.mjs';
import { SESSION_ID_RE } from './briefs.mjs';
import { displayPath, validThreadId } from './reviews.mjs';
import { askPrompt, validAskId, ASK_TOOLS } from './asks.mjs';
import { notesPrompt, validNoteId } from './pr-notes.mjs';
import { validItemId } from './queue.mjs';
import { editorUrl, editorViewer, withBriefEditor, withSessionEditors } from './editor.mjs';
import {
  STACK_BODY_LIMIT,
  STACK_ID_RE,
  resolveStackSpawnDir,
  stampForeign,
  validateStackEdit,
  validateStackLabel,
  withStackEditor,
  withStacksEditor,
} from './stacks.mjs';
import { DEFAULT_STACKS_MODEL } from './config.mjs';
import { validateDormantRequest } from './dormant.mjs';
import { validJobName } from './jobs.mjs';
import { MAX_FIRST, MAX_TASK, MODES, SlackError, isPersonTarget, linkMinutes, parseSlackUrl, validLinkId } from './slack.mjs';

export const API_VERSION = 1;

/** How much of a Codex rollout a patch card reads for its diff preview (the pending call is near the end). */
const PATCH_TAIL_BYTES = 512 * 1024;
const patchTails = new Map(); // rollout → { key: size:mtime, text }: a waiting card is polled

/** A rollout's tail for a patch card's preview, read again only when the file changed. */
function patchTail(file) {
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return null;
  }
  const key = `${st.size}:${st.mtimeMs}`;
  const hit = patchTails.get(file);
  if (hit?.key === key) return hit.text;
  const text = readFileTail(file, PATCH_TAIL_BYTES);
  if (patchTails.size >= 8) patchTails.delete(patchTails.keys().next().value);
  patchTails.set(file, { key, text });
  return text;
}

const SESSION_ROUTE = /^\/api\/hosts\/([^/]+)\/sessions\/([^/]+)\/(peek|screen|input|messages|send|keys|answer|kill|sleep|rename|autoname|branch)$/;
const POST_ACTIONS = new Set(['input', 'send', 'keys', 'answer', 'kill', 'sleep', 'rename', 'autoname', 'branch']);

const GROUP_ID_RE = /^[A-Za-z0-9._:-]{1,120}$/;
const MEMBER_HOST_RE = /^[^/\s]{1,128}$/;
const MEMBER_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const MAX_GROUP_LABEL = 200;

/**
 * The body of POST /api/groups/edit, validated: `{ op: "rename", id, label }`,
 * `{ op: "move", host, session, to }` / `{ op: "move", host, session, label }` (a new group),
 * `{ op: "create", label }` (an empty group) or `{ op: "delete", id }` (an empty group).
 */
export function groupEditOp(body) {
  const b = body && typeof body === 'object' ? body : {};
  const label = () => {
    const l = typeof b.label === 'string' ? b.label.trim() : '';
    if (!l || l.length > MAX_GROUP_LABEL) throw new HttpError(`label must be 1-${MAX_GROUP_LABEL} characters`, 400);
    return l;
  };
  const groupId = (v, what) => {
    if (typeof v !== 'string' || !GROUP_ID_RE.test(v)) throw new HttpError(`invalid ${what}`, 400);
    return v;
  };
  if (b.op === 'rename') return { op: 'rename', id: groupId(b.id, 'group id'), label: label() };
  if (b.op === 'move') {
    if (typeof b.host !== 'string' || !MEMBER_HOST_RE.test(b.host)) throw new HttpError('invalid host', 400);
    if (typeof b.session !== 'string' || !MEMBER_ID_RE.test(b.session)) throw new HttpError('invalid session', 400);
    const op = { op: 'move', host: b.host, session: b.session };
    return b.to != null ? { ...op, to: groupId(b.to, 'target group id') } : { ...op, label: label() };
  }
  if (b.op === 'create') return { op: 'create', label: label() };
  if (b.op === 'delete') return { op: 'delete', id: groupId(b.id, 'group id') };
  throw new HttpError('op must be "rename", "move", "create" or "delete"', 400);
}
const SPAWN_ROUTE = /^\/api\/hosts\/([^/]+)\/spawn$/;
const AUTONAME_ROUTE = /^\/api\/hosts\/([^/]+)\/autoname$/;
const UPLOAD_ROUTE = /^\/api\/hosts\/([^/]+)\/uploads$/;
const FILES_ROUTE = /^\/api\/hosts\/([^/]+)\/sessions\/([^/]+)\/files\/(stat|raw|open|plain)$/;
const COMPLETE_ROUTE = /^\/api\/hosts\/([^/]+)\/sessions\/([^/]+)\/complete$/;
const COMPLETE_KINDS = new Set(['skills', 'files', 'brain']);
const DIFF_ROUTE = /^\/api\/hosts\/([^/]+)\/sessions\/([^/]+)\/(diffs?)$/;
const REVIEW_ROUTE = /^\/api\/hosts\/([^/]+)\/sessions\/([^/]+)\/review(?:\/(submit)|\/(threads)(?:\/([^/]+)(?:\/(reply))?)?)?$/;
/** Side questions: POST …/sessions/:id/ask starts one in a fork of the session; GET / DELETE /asks/:ask polls / cancels it. */
const ASK_ROUTE = /^\/api\/hosts\/([^/]+)\/sessions\/([^/]+)\/ask$/;
const ASK_ID_ROUTE = /^\/api\/hosts\/([^/]+)\/asks\/([^/]+)$/;
/** The prompt queue: …/queue (GET list, POST add), …/queue/pause, …/queue/:item (PUT edit, DELETE), …/queue/:item/send|move. */
const QUEUE_ROUTE = /^\/api\/hosts\/([^/]+)\/sessions\/([^/]+)\/queue(?:\/(pause)|\/([^/]+)(?:\/(send|move))?)?$/;
/** A review comment quotes the selected code: room for a big selection. */
const REVIEW_BODY_LIMIT = 1024 * 1024;
const BRIEF_ROUTE = /^\/api\/hosts\/([^/]+)\/sessions\/([^/]+)\/brief(\/regenerate)?$/;
const MEMO_SEGMENT_ROUTE = /^\/api\/memos\/recordings\/([^/]+)\/segments\/(\d{1,3})$/;
const MEMO_FINISH_ROUTE = /^\/api\/memos\/recordings\/([^/]+)\/finish$/;
const MEMO_ROUTE = /^\/api\/memos\/([^/]+)(\/retry)?$/;
const NOTES_ROUTE = /^\/api\/hosts\/([^/]+)\/notes\/(tree|search|file|raw)$/;
const SPAWN_DIRS_ROUTE = /^\/api\/hosts\/([^/]+)\/spawn-dirs$/;
const STACKS_ROUTE = /^\/api\/hosts\/([^/]+)\/stacks(\/sync)?$/;
const STACK_ROUTE = /^\/api\/hosts\/([^/]+)\/stacks\/([^/]+)(\/spawn|\/rename|\/add)?$/;
const SESSION_STACK_SPAWN_ROUTE = /^\/api\/hosts\/([^/]+)\/sessions\/([^/]+)\/stack\/(spawn|link)$/;
/** A sibling spawn may create a stack first (`stack ensure` → one model call, ≤ 150 s). */
const STACK_SPAWN_PROXY_MS = 180 * 1000;
const REPOS_ROUTE = /^\/api\/hosts\/([^/]+)\/repos(?:\/(sync|service))?$/;
const JOBS_ROUTE = /^\/api\/hosts\/([^/]+)\/jobs(?:\/([^/]+)(?:\/(run|enabled))?)?$/;
/** `overmind jobs run` starts a session (tmux + the agent): give a peer longer than the CLI's 60 s. */
const JOB_RUN_PROXY_MS = 90 * 1000;
const USAGE_ROUTE = /^\/api\/hosts\/([^/]+)\/usage$/;
const PRS_ROUTE = /^\/api\/hosts\/([^/]+)\/prs(?:\/(checkout|spawn|seen))?$/;
/** A PR in the diff reviewer without a session: …/prs/:owner/:repo/:n/diff | ask | notes[/:note[/post]] | notes/handoff. */
const PR_REVIEW_ROUTE = /^\/api\/hosts\/([^/]+)\/prs\/([^/]+)\/([^/]+)\/(\d{1,9})\/(diff|ask|notes)(?:\/([^/]+)(?:\/(post))?)?$/;
const SHA_RE = /^[0-9a-f]{40}$/;
/** What a side question about a PR may run: read-only git, to see the PR's files rather than the clone's working tree. */
const PR_ASK_TOOLS = [...ASK_TOOLS, 'Bash(git show:*)', 'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(git blame:*)'];
/** `owner/repo#123` — what the PR screen sends; the CLI parses it again. */
const PR_REF_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}#[1-9][0-9]{0,9}$/;
/** A checkout fetches the PR's head (a big repo, a slow link): the peer gets as long as the CLI. */
const PR_CHECKOUT_PROXY_MS = 5 * 60 * 1000;
/** A PR fetch is four `gh` searches, up to 4 pages each: give a peer as long as its CLI gets. */
const PRS_PROXY_MS = 130 * 1000;
const TASKS_ROUTE = /^\/api\/hosts\/([^/]+)\/tasks(?:\/(status|spawn))?$/;
/** A Productive task: its numeric id. */
const TASK_ID_RE = /^[1-9][0-9]{0,14}$/;
/** Scheduled sessions: GET list, POST add, POST :id/cancel (`overmind schedule`). */
const SCHEDULE_ROUTE = /^\/api\/hosts\/([^/]+)\/schedule(?:\/([a-z0-9]{1,24})\/(cancel))?$/;
/** A `--at` as the UI sends it (`2026-10-29T07:30`, `tomorrow 09:00`, `in 2h`): passed to the CLI as one flag value. */
const SCHEDULE_AT_RE = /^[A-Za-z0-9 :+-]{1,40}$/;
const SCHEDULE_TIME_RE = /^\d{1,2}:\d{2}$/;
/** A Productive task link: `https://app.productive.io/<org>-<slug>/tasks/<id>`. */
const TASK_URL_RE = /^https?:\/\/app\.productive\.io\/\d+-[\w-]+\/tasks?\/([1-9][0-9]{0,14})(?:[/?#].*)?$/;
/** A task fetch is a few API calls; status changes and spawns one more. */
const TASKS_PROXY_MS = 130 * 1000;
const FOCUS_ROUTE = /^\/api\/hosts\/([^/]+)\/focus$/;
/** `focus start` runs Shortcuts and quits apps: a few seconds. */
const FOCUS_PROXY_MS = 45 * 1000;
const HARNESSES_ROUTE = /^\/api\/hosts\/([^/]+)\/harnesses$/;
/** `overmind harness list` runs `pi --list-models` (a node start): keep its answer a while. */
const HARNESSES_TTL_MS = 10 * 60 * 1000;
const HARNESS_DEFAULTS_ROUTE = /^\/api\/hosts\/([^/]+)\/harness-defaults$/;
const HARNESS_IDS = ['claude', 'codex', 'pi'];
// Fallback effort levels for a CLI that predates `efforts` in `overmind harness list`.
const DEFAULT_EFFORTS = { claude: ['low', 'medium', 'high', 'xhigh', 'max'], codex: ['minimal', 'low', 'medium', 'high', 'xhigh'], pi: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] };
const SLACK_LINK_ACTION_ROUTE = /^\/api\/slack\/links\/([^/]+)\/(unlink|relink)$/;
/** `overmind slack history | thread | file`: the linked session reads its conversation (read-only). */
const SLACK_READS = new Set(['history', 'thread', 'file']);
const SLACK_ACTIONS = new Set(['/api/slack/link', '/api/slack/reply', ...[...SLACK_READS].map((a) => `/api/slack/${a}`)]);
const DORMANT_ROUTE = /^\/api\/hosts\/([^/]+)\/dormant(?:\/(restore|forget))?$/;
/** A restore types launch lines into new tmux panes; `--all` may bring back many sessions. */
const DORMANT_PROXY_MS = 6 * 60 * 1000;
/** Restored sessions register in `overmind list` within seconds: refresh the list and stacks then. */
const DORMANT_SETTLE_MS = [3000, 10000];

export const DEFAULT_QUICK_REPLIES = [
  { label: 'Continue', text: 'Continue.' },
  { label: 'Yes', text: 'Yes' },
  { label: 'No', text: 'No' },
  { label: '1', text: '1' },
  { label: '2', text: '2' },
];

/**
 * @param {object} deps
 *   config      normalized config (lib/config.mjs)
 *   overmind       lib/overmind.mjs instance (local discovery)
 *   backend     lib/backends.mjs instance (peek/send/keys)
 *   transcripts lib/transcript.mjs reader
 *   spawner     lib/spawn.mjs spawner
 *   brancher    lib/branch.mjs#createBrancher (…/branch: a new session from a message; absent → 501)
 *   killer      lib/kill.mjs killer (kill action; absent → 501)
 *   cli         lib/overmind-cli.mjs instance — `rename`, `nameOne`, `usage`, `prs`, `prCheckout`, `tasks`, `taskShow`, `taskStatus`, `schedule`, `scheduleAdd`, `scheduleCancel` (absent → 501)
 *   autoNamer   lib/autoname.mjs instance (autoname route + health; absent → 501)
 *   spawnNamer  lib/autoname.mjs#createSpawnNamer — a targeted naming pass after an unnamed
 *               spawn with a first prompt (only when web.autoName is enabled; absent → none)
 *   uploader    lib/uploads.mjs instance (uploads route; absent → 501)
 *   transcriber lib/transcribe.mjs instance (POST /api/transcribe, settings.transcribe; absent → off)
 *   speaker     lib/transcribe.mjs#createSpeaker (POST /api/speak, settings.speak; absent → off)
 *   memos       lib/memos.mjs#createMemos (/api/memos…, settings.memos; needs the transcriber's key)
 *   operator    lib/operator.mjs instance (GET/POST /api/operator; absent → 501)
 *   files       lib/files.mjs instance (files/stat|raw|open|plain; absent → 501)
 *   completer   lib/complete.mjs instance (…/complete: composer autocomplete; absent → 501)
 *   differ      lib/diff.mjs#createDiffer (…/diff, …/diffs: the diff reviewer; absent → 501)
 *   touched     lib/touched.mjs index — the files a session worked on (…/diffs finds their checkouts)
 *   reviews     lib/reviews.mjs#createReviews (…/review: comment threads sent to the session; absent → 501)
 *   asks        lib/asks.mjs#createAsks (…/ask, /asks/:id: side questions in a fork of the session; absent → 501)
 *   prNotes     lib/pr-notes.mjs#createPrNotes (…/prs/:owner/:repo/:n/notes: review notes on a PR without a session; absent → 501)
 *   queue       lib/queue.mjs#createPromptQueue (…/queue: prompts that wait for the run to end; absent → 501)
 *   briefs      lib/briefs.mjs instance (brief, brief/regenerate; absent → 501)
 *   notes       lib/notes.mjs instance (notes/tree|search|file|raw; absent → 501: web.notes.root unset)
 *   spawnDirs   lib/spawn-dirs.mjs#createSpawnDirsEditor (GET/PUT spawn-dirs; absent → 501)
 *   repos       lib/repos.mjs#createRepos (GET/PUT repos, POST repos/sync|service; absent → 501)
 *   jobs        lib/jobs.mjs#createJobs (GET jobs[/:name], POST jobs/:name/run|enabled; absent → 501)
 *   stacks      lib/stacks.mjs#createStacks (…/stacks routes, sibling spawn, sync after kill; absent → 501)
 *   focus       lib/focus.mjs instance (/api/hosts/:host/focus; absent → 501)
 *   dormant     lib/dormant.mjs#createDormant (…/dormant routes: list / restore / forget; absent → 501)
 *   grouper     lib/grouping.mjs instance when THIS host runs grouping (absent → proxy to the
 *               grouping host, or a disabled response)
 *   inbox       lib/inbox.mjs instance when THIS host runs the inbox (absent → proxy to
 *               config.inbox.host, or a disabled response)
 *   warmOvermind   keep the merged /api/overmind warm in the background (lib/snapshot.mjs)
 *   name, version, startedAt   for /api/health
 *   fetchPeerHost, proxyToPeer, streamToPeer, streamFromPeer (optional, for tests)
 * @returns {(req, url) => Promise<{status, body}>}  throws HttpError / BackendError.
 *   The function carries `.refreshOvermind()` and `.stop()` (clears the background refresh).
 */
export function createApi({
  config,
  overmind,
  backend,
  transcripts,
  spawner,
  brancher = null,
  killer = null,
  cli = null,
  autoNamer = null,
  spawnNamer = null,
  uploader = null,
  transcriber = null,
  memos = null,
  speaker = null,
  operator = null,
  files = null,
  completer = null,
  briefs = null,
  differ = null,
  touched = null,
  reviews = null,
  asks = null,
  prNotes = null,
  queue = null,
  // lib/events.mjs: GET /api/events, and the topics a rebuilt snapshot changed (#40)
  events = null,
  notes = null,
  spawnDirs = null,
  repos = null,
  jobs = null,
  stacks = null,
  dormant = null,
  focus = null,
  grouper = null,
  inbox = null,
  slack = null,
  groupingDiscoveryMs = 5 * 60 * 1000,
  name = 'overmind-web',
  version = '0.0.0',
  startedAt = Date.now(),
  fetchPeerHost = defaultFetchPeerHost,
  proxyToPeer = defaultProxyToPeer,
  streamToPeer = defaultStreamToPeer,
  streamFromPeer = defaultStreamFromPeer,
  peerOvermindTimeoutMs = 6000,
  peerProxyTimeoutMs = 20000,
  peerUploadTimeoutMs = 15 * 60 * 1000,
  warmOvermind = true,
  overmindRefreshMs = 3000,
  overmindIdleAfterMs = 90 * 1000,
  logError = () => {},
  sleep = defaultSleep,
  answerKeyGapMs = 80,
  spawnLinkWaitMs = 45 * 1000,
}) {
  // Each host advertises its start directories: `spawnDirs` (the New session menu) and, when it
  // has any, `hiddenSpawnDirs` (allowed for spawns, e.g. an app's embedded panel, but not offered).
  const spawnDirsInfo = () => ({
    spawnDirs: config.spawnDirs,
    ...(config.hiddenSpawnDirs?.length ? { hiddenSpawnDirs: config.hiddenSpawnDirs } : {}),
  });
  // Each host advertises whether it has a notes explorer (like its spawnDirs).
  const notesInfo = () => (notes ? { notes: { name: notes.name ?? null } } : {});
  // …and its session stacks, compact, so a peer can stamp the rows of their members on its side.
  const stacksInfo = () => (stacks ? { stacks: stacks.compact() } : {});
  // …and marks its voice operator's row (`operator: true`), which the UI keeps out of session lists.
  const stampOperator = (host) => (operator ? operator.stamp(host) : host);

  // `home`: a `~/…` path from the UI (the embed view's `dir`) is matched against the absolute
  // spawnDirs and session cwds.
  async function buildOvermind({ force = false } = {}) {
    const selfHost = stampOperator({ ...(await overmind.localHost({ force })), ...spawnDirsInfo(), home: os.homedir(), ...notesInfo(), ...stacksInfo() });
    const peerNames = Object.keys(config.peers);
    const peerHosts = await Promise.all(
      peerNames.map((n) => fetchPeerHost(n, config.peers[n], { timeoutMs: peerOvermindTimeoutMs })),
    );
    // Editor links are added per request (handleOvermind): they depend on where the browser is.
    // A member of a stack homed on another host gets that stack on its row here.
    // `shared` is this server's call (hosts.<name>.shared), whatever a peer says of itself.
    const shared = new Set(config.sharedHosts ?? []);
    const hosts = stampForeign([selfHost, ...peerHosts]).map((h) => ({ ...h, shared: shared.has(h.name) }));
    return { self: config.self, hosts };
  }

  // The merged overmind, served stale-while-revalidate so a page load never waits on
  // discovery or the slowest peer (see lib/snapshot.mjs). A background tick lists this host
  // only when lib/overmind.mjs says so (a watched change, its age bound); without a healthy
  // watcher (OVERMIND_WEB_WATCH=0, degraded) every tick lists, as it always did.
  const watched = () => overmind.status?.().mode === 'watch';
  const snapshot = warmOvermind
    ? createSnapshot({
        build: ({ force = false } = {}) => buildOvermind({ force: force || !watched() }),
        refreshMs: overmindRefreshMs,
        idleAfterMs: overmindIdleAfterMs,
        logError,
        onBuilt: (prev, next) => {
          for (const topic of overmindChanges(prev, next)) events?.publish(topic);
        },
      })
    : null;

  /**
   * After a mutation: drop the local cache and rebuild the merged snapshot behind it.
   * `wait`: resolve once a build that started after this call is done (capped at `waitMs`),
   * so the next /api/overmind already shows the change (a settings save, not a spawn).
   */
  function refreshOvermind({ wait = false, waitMs = 3000 } = {}) {
    overmind.invalidate?.();
    const p = snapshot?.refresh({ fresh: wait, force: true }).catch(() => {});
    if (!wait || !p) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, waitMs);
      timer.unref?.();
      p.then(() => (clearTimeout(timer), resolve()));
    });
  }

  async function handleOvermind(req, url) {
    // Editor links are this server's to build: its `web.editor` and its ssh aliases, for the
    // machine the browser is on.
    const ec = editorViewer(config, req);
    const withEditors = (body) => ({ ...body, hosts: body.hosts.map((h) => withSessionEditors(h, ec)) });
    if (url.searchParams.get('local') === '1') {
      // Peers poll this: the local host (lib/overmind.mjs: the last list while the watcher saw
      // no change, else a fresh one; 2s TTL without a watcher), never the merged snapshot.
      const selfHost = stampOperator({ ...(await overmind.localHost()), ...spawnDirsInfo(), home: os.homedir(), ...notesInfo(), ...stacksInfo() });
      return { status: 200, body: withEditors({ self: config.self, hosts: [selfHost] }) };
    }
    if (snapshot) return { status: 200, body: withEditors(await snapshot.get()) };
    return { status: 200, body: withEditors({ ...(await buildOvermind()), snapshotAt: Date.now() }) };
  }

  async function resolveLocalSession(id, { force = false } = {}) {
    const host = await overmind.localHost({ force });
    if (!host.ok) throw new HttpError(`session discovery failed: ${host.error}`, 503);
    const session = findSession(host.sessions, id);
    if (!session) throw new HttpError(`unknown session: ${id}`, 404);
    return session;
  }

  async function localSessionAction({ action, id, url, req }) {
    if (action === 'peek') {
      const lines = clampLines(url.searchParams.get('lines'));
      const session = await resolveLocalSession(id);
      const text = await backend.peek(session, lines);
      return {
        status: 200,
        body: { host: config.self, id: session.session_id, backend: session.backend, lines, text, capturedAt: Date.now() },
      };
    }

    if (action === 'screen') {
      const session = await resolveLocalSession(id);
      const frame = await backend.screen(session);
      return { status: 200, body: { host: config.self, id: session.session_id, backend: session.backend, ...frame, capturedAt: Date.now() } };
    }

    if (action === 'messages') {
      const limit = clampLines(url.searchParams.get('limit'), 60, 1, 500);
      // `after` (the previous answer's cursor; present but empty = none yet) selects the delta
      // shape: only what changed since, the screen prompt as its own `screen` field. Without it,
      // today's shape (an old UI), the screen prompt pushed into `messages`.
      const after = url.searchParams.get('after');
      const session = await resolveLocalSession(id);
      const result = await transcripts.delta(session, { limit, after });
      if (!result) throw new HttpError('transcript not found for this session', 404);
      // Over the window (an open question further back is an orphan of a killed run), the full
      // window even when the answer is a delta: from the cached list, never another read.
      const onScreen = await screenQuestion(session, result.all.slice(-limit));
      if (after === null && onScreen) result.messages.push(onScreen);
      return {
        status: 200,
        body: {
          host: config.self,
          id: session.session_id,
          status: session.status,
          backend: session.backend,
          name: session.name,
          limit,
          messages: result.messages,
          // The prompts waiting for this run to end (lib/queue.mjs), null when none.
          queue: (await queue?.peek(session).catch(() => null)) ?? null,
          total: result.total,
          truncated: result.truncated,
          updatedAt: result.updatedAt,
          capturedAt: Date.now(),
          // Deltas (#37): `full` = replace the list; else keep what is before `from` and append.
          full: result.full,
          from: result.from,
          cursor: result.cursor,
          ...(after === null ? {} : { screen: onScreen ?? null }),
        },
      };
    }

    const body = await readJsonBody(req);
    if (action === 'kill') {
      if (!killer) throw new HttpError('kill is not available on this server', 501);
      const session = await resolveLocalSession(id);
      const result = await killer.kill(session);
      refreshOvermind();
      // The StackBrief marks it closed; best effort (logged by lib/stacks.mjs), never fails the kill.
      stacks?.sync('kill').catch(() => {});
      return {
        status: 200,
        body: { ok: true, host: config.self, id: session.session_id, name: session.name ?? null, ...result },
      };
    }

    if (action === 'sleep') {
      // Close, but keep it dormant: `overmind sleep` ends it and records it; restore brings it back.
      if (typeof cli?.sleep !== 'function') throw new HttpError('sleep is not available on this server', 501);
      const session = await resolveLocalSession(id);
      if (!session.session_id || session.session_id.startsWith('pid-')) {
        throw new HttpError('this session has no session id yet — nothing to resume it from', 409);
      }
      let report;
      try {
        report = await cli.sleep({ target: session.session_id });
      } catch (err) {
        if (err?.missing) throw new HttpError("this host's overmind CLI has no `sleep` command — update overmind there", 501);
        throw new HttpError(`sleep failed: ${err?.message ?? err}`, err?.timedOut ? 504 : 502);
      }
      const terminal = session.backend === 'iterm' && killer?.closeTab ? await killer.closeTab(session) : report.terminal;
      refreshOvermind();
      return {
        status: 200,
        body: { ...report, ok: true, host: config.self, id: session.session_id, name: session.name ?? null, terminal },
      };
    }

    if (action === 'rename') {
      if (typeof cli?.rename !== 'function') throw new HttpError('rename is not available on this server', 501);
      const check = validateTitle(body.title);
      if (!check.ok) throw new HttpError(check.error, 400);
      const session = await resolveLocalSession(id);
      // The session id, never a fuzzy name: `overmind rename` types into a live agent.
      const target = session.session_id && !session.session_id.startsWith('pid-') ? session.session_id : String(session.pid);
      let report;
      try {
        report = await cli.rename({ target, title: check.title });
      } catch (err) {
        throw new HttpError(`rename failed: ${err?.message ?? err}`, err?.timedOut ? 504 : 502);
      }
      if (report.result === 'held') {
        // Waiting on a prompt: nothing was typed. 409 so the UI rolls back and says why.
        return { status: 409, body: { host: config.self, id: session.session_id, error: report.message || 'session is waiting on you — nothing sent', ...report } };
      }
      refreshOvermind();
      return { status: 200, body: { host: config.self, id: session.session_id, ...report, ok: true } };
    }

    if (action === 'autoname') {
      if (typeof cli?.nameOne !== 'function') throw new HttpError('naming is not available on this server', 501);
      const session = await resolveLocalSession(id);
      const target = session.session_id && !session.session_id.startsWith('pid-') ? session.session_id : String(session.pid);
      let out;
      try {
        out = await cli.nameOne({ target, refresh: true });
      } catch (err) {
        throw new HttpError(`naming failed: ${err?.message ?? err}`, err?.timedOut ? 504 : 502);
      }
      const { renamed, held, errors } = parseNameOutput(`${out.stdout}\n${out.stderr}`);
      const base = { host: config.self, id: session.session_id };
      if (held.length) return { status: 409, body: { ...base, error: `session is waiting on you — nothing sent (${held[0]})` } };
      if (errors.length && !renamed.length) return { status: 502, body: { ...base, error: `naming failed: ${errors[0]}` } };
      refreshOvermind();
      return { status: 200, body: { ...base, ok: true, name: renamed[0]?.to ?? null } };
    }

    if (action === 'send') {
      const check = validateSendText(body.text);
      if (!check.ok) throw new HttpError(check.error, 400);
      const session = await resolveLocalSession(id);
      await backend.send(session, check.text);
      return { status: 200, body: { ok: true } };
    }

    if (action === 'input') {
      const check = validateInputData(body.data);
      if (!check.ok) throw new HttpError(check.error, 400);
      const session = await resolveLocalSession(id);
      await backend.input(session, check.data);
      return { status: 200, body: { ok: true } };
    }

    if (action === 'answer') return answerQuestion(id, body);

    if (action === 'branch') {
      if (!brancher) throw new HttpError('branching is not available on this server', 501);
      const session = await resolveLocalSession(id);
      await checkEffort(body?.harness || session.harness || 'claude', typeof body?.model === 'string' ? body.model : '', body?.effort);
      let result;
      try {
        result = await brancher.branch(session, body);
      } catch (err) {
        if (err?.status) throw new HttpError(err.message, err.status);
        throw err;
      }
      refreshOvermind();
      return { status: 200, body: { ok: true, host: config.self, ...result, spawn: { ok: true, host: config.self, ...result.spawn } } };
    }

    // keys
    const check = validateKey(body.key);
    if (!check.ok) throw new HttpError(check.error, 400);
    const session = await resolveLocalSession(id);
    await backend.keys(session, check.key);
    return { status: 200, body: { ok: true } };
  }

  /**
   * The prompt the terminal shows, as a question message, when the transcript has none open:
   * Claude Code writes an AskUserQuestion call there only once it is answered, and Codex never
   * writes its approval menu at all. Null otherwise.
   */
  async function screenQuestion(session, messages) {
    const parse = screenPromptParser(session.harness);
    if (session.status !== 'waiting' || !parse) return null;
    const last = messages.findLast((m) => m.kind === 'question');
    if (last && !last.answers && !last.declined) return null;
    let screen;
    try {
      screen = await backend.peek(session, 80);
    } catch {
      return null;
    }
    const prompt = parse(screen, { request: session.approval_id ?? null, cwd: session.cwd ?? null });
    if (!prompt) return null;
    const { id, questions } = prompt;
    // A Codex patch menu draws its diff above it, in the history (cut to the pane): the card shows
    // the pending call's patch from the rollout instead, when its files and +/- lines are the
    // ones drawn there.
    if (prompt.kind === 'patch' && session.transcript) {
      const preview = codexPatchPreview(patchTail(session.transcript), {
        files: prompt.files,
        drawn: prompt.drawn,
        cwd: session.cwd,
        request: session.approval_id,
      });
      if (preview) questions[0].preview = preview;
    }
    return { role: 'assistant', kind: 'question', id, questions, text: questionsText(questions), ts: Date.now(), final: true };
  }

  /**
   * Answer the session's pending AskUserQuestion prompt by typing what a human would. Only the
   * prompt named by `toolUseId`, only while it is unanswered, the session waits, and the
   * terminal shows it untouched — anything else is a 409 and nothing is typed.
   */
  async function answerQuestion(id, body) {
    const toolUseId = typeof body.toolUseId === 'string' ? body.toolUseId : '';
    // A screen answer checks the row's `approval_id` against the screen: from a fresh list, or a
    // cached row of an earlier request with the same text would let a stale card pick this one.
    const session = await resolveLocalSession(id, { force: toolUseId.startsWith('screen:') });
    if (!toolUseId) throw new HttpError('toolUseId is required', 400);
    if (toolUseId.startsWith('screen:')) return answerScreenQuestion(session, toolUseId, body);
    const result = await transcripts.messages(session, 500);
    const prompt = result?.messages.find((m) => m.kind === 'question' && m.id === toolUseId);
    if (!prompt) throw new HttpError('no such question in this session', 404);
    if (prompt.answers || prompt.declined) throw new HttpError('this question has already been answered', 409);
    if (session.status !== 'waiting') throw new HttpError('the session is not waiting on a question', 409);
    const check = validateAnswer(body, prompt.questions);
    if (!check.ok) throw new HttpError(check.error, 400);
    const screen = await backend.peek(session, 80);
    if (!screenShowsPrompt(screen, prompt.questions)) {
      throw new HttpError('the terminal is not showing this question untouched — answer it there', 409);
    }
    for (const step of answerSteps(prompt.questions, check.answers)) {
      if (step.text) await backend.type(session, step.text);
      else await backend.keys(session, step.key);
      await sleep(answerKeyGapMs);
    }
    refreshOvermind();
    return { status: 200, body: { ok: true } };
  }

  /**
   * The same for a prompt read off the screen: one tab at a time, each its own `screen:` id.
   * The keys move a cursor relative to where it is, so a single pick (every Codex approval) reads
   * the screen again before each key after the first (its peek is the check) and before its
   * Enter: the same prompt, the cursor where the keys so far put it — else nothing more and a
   * 409 (someone pressed a key in the terminal, or another approval took its place: Enter would
   * pick what the user did not, and its cursor is left at most one ↓ off).
   */
  async function answerScreenQuestion(session, toolUseId, body) {
    if (session.status !== 'waiting') throw new HttpError('the session is not waiting on a question', 409);
    const parse = screenPromptParser(session.harness);
    const read = async () => (parse ? parse(await backend.peek(session, 80), { request: session.approval_id ?? null }) : null);
    const prompt = await read();
    if (prompt?.id !== toolUseId) throw new HttpError('the terminal is no longer showing this question', 409);
    const check = validateAnswer(body, prompt.questions);
    if (!check.ok) throw new HttpError(check.error, 400);
    if (!prompt.untouched) throw new HttpError('the terminal is not showing this question untouched — answer it there', 409);
    const pick = finalPick(prompt.questions, check.answers);
    const steps = answerSteps(prompt.questions, check.answers);
    for (const [i, step] of steps.entries()) {
      // Down × pick, then Enter: before step i the cursor is on option i.
      if (pick != null && (i > 0 || i === steps.length - 1)) await cursorOn(read, toolUseId, i);
      if (step.text) await backend.type(session, step.text);
      else await backend.keys(session, step.key);
      await sleep(answerKeyGapMs);
    }
    refreshOvermind();
    return { status: 200, body: { ok: true } };
  }

  /** Resolves once the screen shows prompt `id` with the cursor on `pick` (the redraw may lag a key). */
  async function cursorOn(read, id, pick) {
    for (let tries = 0; ; tries += 1) {
      const now = await read().catch(() => null);
      if (now?.id !== id) throw new HttpError('the terminal changed while answering — nothing was picked; answer it there', 409);
      if (now.cursorAt === pick) return;
      if (tries >= 4) throw new HttpError('the cursor is not on that option — nothing was picked; answer it there', 409);
      await sleep(answerKeyGapMs);
    }
  }

  /**
   * `slack` on a spawn: `{ url, minutes, mode?, task?, from? }` — the session starts linked. Checked
   * before anything opens; only the bridge's own host links its sessions. `from`: the Slack user
   * whose mention started it (`slack.spawn`) — the prompt is their request, not the owner's.
   */
  function spawnSlackRequest(raw, prompt) {
    if (raw == null) return null;
    if (typeof raw !== 'object' || Array.isArray(raw)) throw new HttpError('slack must be { url, minutes, mode?, task? }', 400);
    const bridge = bridgeFor(config.self);
    if (!(slack && bridge === config.self)) {
      if (!bridge || bridge === config.self) throw new HttpError('no server runs Slack links (slack.host)', 400);
      if (!config.peers[bridge]) throw new HttpError(`Slack bridge "${bridge}" is not a peer with a web URL`, 400);
    }
    const url = typeof raw.url === 'string' ? raw.url.trim() : '';
    if (!url) throw new HttpError('slack.url is required: a Slack thread or channel link, or @person', 400);
    if (!isPersonTarget(url)) {
      try {
        parseSlackUrl(url);
      } catch (err) {
        throw new HttpError(err.message, 400);
      }
    }
    let minutes;
    try {
      minutes = linkMinutes(raw.minutes) ?? 'forever';
    } catch (err) {
      throw new HttpError(`slack.${err.message}`, 400);
    }
    if (raw.mode != null && !MODES.includes(raw.mode)) throw new HttpError(`slack.mode must be one of: ${MODES.join(', ')}`, 400);
    if (raw.task != null && (typeof raw.task !== 'string' || raw.task.trim().length > MAX_TASK)) throw new HttpError(`slack.task must be a string of at most ${MAX_TASK} chars`, 400);
    if (prompt.trim().length > MAX_FIRST) throw new HttpError(`the prompt is too long for a session linked to Slack (max ${MAX_FIRST} chars)`, 400);
    if (raw.from != null && (typeof raw.from !== 'string' || !/^[UW][A-Z0-9]+$/.test(raw.from))) throw new HttpError('slack.from must be a Slack user id (U…)', 400);
    return { url, minutes, mode: raw.mode ?? undefined, task: raw.task?.trim() || undefined, ...(raw.from ? { firstFrom: raw.from } : {}) };
  }

  /** Link a session of this host: by the bridge here, else through the bridge's host (`slack.host`). */
  async function slackLink(body) {
    const bridge = bridgeFor(config.self);
    if (slack && bridge === config.self) return slack.link({ ...body, host: config.self });
    const peerUrl = bridge && bridge !== config.self ? config.peers[bridge] : null;
    if (!peerUrl) throw new SlackError(`Slack bridge "${bridge}" is not a peer with a web URL`, 502);
    const r = await proxyToPeer(peerUrl, {
      method: 'POST',
      pathname: '/api/slack/link',
      body: JSON.stringify({ ...body, host: config.self }),
      timeoutMs: peerProxyTimeoutMs,
    });
    if (r.status !== 200) throw new SlackError(r.body?.error ?? `HTTP ${r.status} from ${bridge}`, r.status);
    return r.body;
  }

  /** Link a just-spawned session once it has a session id; its prompt goes in with the intro. */
  async function linkSpawned(tmuxSession, link, first) {
    const deadline = Date.now() + spawnLinkWaitMs;
    for (;;) {
      try {
        return await slackLink({ ...link, tmuxSession, first });
      } catch (err) {
        // 404: not listed yet, 409: no session id yet.
        if (!(err instanceof SlackError) || ![404, 409].includes(err.status) || Date.now() >= deadline) throw err;
      }
      await sleep(1000);
    }
  }

  async function localSpawn(req) {
    const body = await readJsonBody(req);
    // `~/…`: this host's home — a caller on another host (a Slack mention's bridge) does not know it.
    if (typeof body?.dir === 'string' && /^~(\/|$)/.test(body.dir.trim())) body.dir = path.join(os.homedir(), body.dir.trim().slice(1));
    const roots = spawnRoots(config); // hidden spawn dirs are allowed too
    const check = validateSpawnRequest(body, { spawnDirs: config.spawnDirs.map((d) => d.path) });
    if (!check.ok) throw new HttpError(check.error, 400);
    await checkEffort(check.harness, check.model, check.effort);
    const link = spawnSlackRequest(body?.slack, check.prompt);
    try {
      check.dir = await resolveAllowedDir(check.dir, roots);
      // No name typed → let Claude derive one and the auto-namer replace it (when it runs).
      const nameGiven = check.nameGiven !== false || !config.autoName?.enabled;
      // Linked: it starts with no prompt, so nothing runs before it knows it is in Slack — the
      // prompt goes in with the link's intro, as its first prompt.
      const result = await spawner.spawn({ ...check, ...(link ? { prompt: '' } : {}), nameGiven });
      refreshOvermind();
      if (link) {
        try {
          result.slack = await linkSpawned(result.tmuxSession, link, check.prompt);
        } catch (err) {
          const why = err?.message ?? String(err);
          throw new HttpError(`${result.name} started, but linking it to Slack failed: ${why} — its prompt was not sent`, err?.status === 400 ? 400 : 502);
        }
      }
      // Name it as soon as it has answered, not at the next periodic pass. Codex titles its
      // own threads and pi keeps the first prompt; the namer drives Claude's `/rename`.
      if (!nameGiven && check.prompt.trim() && spawnNamer && check.harness === 'claude') {
        spawnNamer.schedule(result.tmuxSession).catch(() => {});
      }
      return { status: 200, body: { ok: true, host: config.self, ...result } };
    } catch (err) {
      if (err?.status) throw new HttpError(err.message, err.status);
      throw err;
    }
  }

  // --- /api/groups: served by the grouping host, proxied from everywhere else ----------
  let discovered = null; // { at, name } — the peer found running grouping (name null: none)

  async function groupsTarget(url) {
    if (grouper) return { kind: 'self' };
    if (url.searchParams.get('local') === '1') return { kind: 'none' }; // never chain
    const host = config.grouping?.host ?? null;
    if (host === config.self) return { kind: 'none' };
    if (host) {
      const peerUrl = config.peers[host];
      if (!peerUrl) return { kind: 'none', error: `grouping.host "${host}" is not a peer with a web URL` };
      return { kind: 'peer', name: host, url: peerUrl };
    }
    // No grouping.host: the first peer whose server runs grouping (cached).
    if (!discovered || Date.now() - discovered.at > groupingDiscoveryMs) {
      let found = null;
      for (const [peer, peerUrl] of Object.entries(config.peers)) {
        const r = await proxyToPeer(peerUrl, { method: 'GET', pathname: '/api/groups', timeoutMs: 3000 });
        if (r.status === 200 && r.body?.enabled === true) {
          found = peer;
          break;
        }
      }
      discovered = { at: Date.now(), name: found };
    }
    return discovered.name ? { kind: 'peer', name: discovered.name, url: config.peers[discovered.name] } : { kind: 'none' };
  }

  async function handleGroups(req, url, action) {
    const target = await groupsTarget(url);
    if (action === 'get') {
      if (target.kind === 'self') return { status: 200, body: grouper.response() };
      if (target.kind === 'peer') {
        const r = await proxyToPeer(target.url, { method: 'GET', pathname: '/api/groups', timeoutMs: peerProxyTimeoutMs });
        if (r.status === 200) return { status: 200, body: r.body };
        discovered = null;
        return { status: 200, body: { ...DISABLED_GROUPS, host: target.name, error: r.body?.error ?? `HTTP ${r.status}` } };
      }
      return { status: 200, body: { ...DISABLED_GROUPS, ...(target.error ? { error: target.error } : {}) } };
    }
    // run
    await readJsonBody(req);
    if (target.kind === 'self') {
      const body = await grouper.runOnce('manual');
      refreshOvermind();
      return { status: body.lastRun?.ok === false ? 502 : 200, body };
    }
    if (target.kind === 'peer') {
      const r = await proxyToPeer(target.url, {
        method: 'POST',
        pathname: '/api/groups/run',
        body: '{}',
        timeoutMs: 6 * 60 * 1000,
      });
      return { status: r.status, body: r.body };
    }
    throw new HttpError(target.error ?? 'smart grouping is not enabled on this overmind (web.grouping.enabled)', 501);
  }

  // --- /api/inbox: served by the inbox host (config inbox.host), proxied from everywhere else
  // action: get · refresh (Scan now) · dismiss `{ id }` · settings `{ scanMinutes?, workHours?, workDays? }`
  const INBOX_PATHS = { get: ['GET', '/api/inbox'], refresh: ['POST', '/api/inbox/refresh'], dismiss: ['POST', '/api/inbox/dismiss'], settings: ['PUT', '/api/inbox/settings'] };
  async function handleInbox(req, url, action) {
    const body = action === 'get' ? null : await readJsonBody(req);
    if (inbox) {
      if (action === 'get') return { status: 200, body: inbox.response() };
      if (action === 'refresh') return { status: 200, body: await inbox.refresh() };
      if (action === 'dismiss') {
        if (typeof body?.id !== 'string' || !body.id) throw new HttpError('id is required', 400);
        const r = inbox.dismiss(body.id);
        if (!r) throw new HttpError(`no inbox item ${body.id}`, 404);
        return { status: 200, body: r };
      }
      const checked = checkInboxSettings(body);
      if (checked.error) throw new HttpError(checked.error, 400);
      // The CLI owns the config file: one `overmind config set inbox.<key>` per knob, then live.
      if (typeof cli?.configSet !== 'function') throw new HttpError('config writes are not available on this server', 501);
      try {
        for (const [key, value] of Object.entries(checked.ok)) await cli.configSet({ key: `inbox.${key}`, value, configFile: config.configFile ?? null });
      } catch (err) {
        throw new HttpError(`could not save the inbox settings: ${err?.message ?? err}`, 502);
      }
      return { status: 200, body: inbox.updateSettings(checked.ok) };
    }
    const host = config.inbox?.host ?? null;
    const off = (error) => ({ status: 200, body: { enabled: false, host, ...(error ? { error } : {}), updatedAt: null, brief: null, sources: {}, items: [] } });
    const fail = (error) => (action === 'get' ? off(error) : { status: 409, body: { error: error ?? 'no server runs the inbox (inbox.host)' } });
    if (!host) return fail(null);
    if (host === config.self) return fail('the inbox is off on this server (OVERMIND_WEB_INBOX)');
    if (url.searchParams.get('local') === '1') return fail(null); // never chain
    const peerUrl = config.peers[host];
    if (!peerUrl) return fail(`inbox.host "${host}" is not a peer with a web URL`);
    const [method, pathname] = INBOX_PATHS[action];
    const r = await proxyToPeer(peerUrl, {
      method,
      pathname,
      ...(body == null ? {} : { body: JSON.stringify(body) }),
      timeoutMs: action === 'refresh' ? 3 * 60 * 1000 : peerProxyTimeoutMs,
    });
    if (action !== 'get' || r.status === 200) return { status: r.status, body: r.body };
    return off(r.body?.error ?? `HTTP ${r.status} from ${host}`);
  }

  /**
   * Slack links (lib/slack.mjs), on the `slack.host` server; the others proxy there. GET status
   * → `{ enabled, host, socket, bot, links, ended }`; POST link `{ host, session | pane, url,
   * minutes, task? }`; POST reply `{ link, text, thread?, pane? }`; POST links/:id/unlink;
   * POST links/:id/relink `{ minutes? }`.
   */
  /** Where a reply comes from: a proxying server stamps its own name; a direct call is this host's. */
  function replyHost(body) {
    return typeof body?.host === 'string' && body.host ? body.host : config.self;
  }

  /** The bridge that links `host`'s sessions: `slack.bridges[host]` (a host with its own Slack app), else `slack.host`. */
  function bridgeFor(host) {
    return config.slack?.bridges?.[host] ?? config.slack?.host ?? null;
  }

  /** Every bridge this server knows: `slack.host` first, then the others of `slack.bridges`. */
  function allBridges() {
    return [...new Set([config.slack?.host, ...Object.values(config.slack?.bridges ?? {})].filter(Boolean))];
  }

  /** The bridge here (`slack`): one action → its answer; errors as HttpError. */
  async function slackHere(action, id, body) {
    try {
      if (action === 'status') return { host: config.self, ...(await slack.status()) };
      if (action === 'unlink') return await slack.unlink(id);
      if (action === 'relink') {
        const link = await slack.relink(id, { minutes: body?.minutes ?? undefined });
        refreshOvermind();
        return link;
      }
      if (action === 'reply') return await slack.reply({ ...(body ?? {}), host: replyHost(body) });
      if (SLACK_READS.has(action)) return await slack[action]({ ...(body ?? {}), host: replyHost(body) });
      // Any host's session: the bridge lists and types into it through that host's web server.
      const target = typeof body?.host === 'string' && body.host ? body.host : config.self;
      if (target !== config.self && !config.peers[target]) throw new HttpError(`unknown host: ${target} (not a peer with a web url)`, 400);
      const link = await slack.link({ ...body, host: target });
      refreshOvermind();
      return link;
    } catch (err) {
      if (err instanceof SlackError) throw new HttpError(err.message, err.status);
      throw err;
    }
  }

  /** One action on bridge `bridge`: here, or proxied once to that peer → `{ status, body }`. */
  async function atBridge(bridge, action, id, body, pathname) {
    if (bridge === config.self) {
      if (!slack) return { status: 409, body: { error: 'Slack links are off on this server (OVERMIND_WEB_SLACK)' } };
      try {
        return { status: 200, body: await slackHere(action, id, body) };
      } catch (err) {
        if (err instanceof HttpError) return { status: err.status, body: { error: err.message } };
        throw err;
      }
    }
    const peerUrl = config.peers[bridge];
    if (!peerUrl) return { status: 409, body: { error: `Slack bridge "${bridge}" is not a peer with a web URL` } };
    return proxyToPeer(peerUrl, {
      method: action === 'status' ? 'GET' : 'POST',
      pathname,
      ...(body == null ? {} : { body: JSON.stringify(body) }),
      // A file comes back whole (base64): up to MAX_FILE_BYTES from Slack, then over here.
      timeoutMs: action === 'file' ? Math.max(peerProxyTimeoutMs, 90000) : peerProxyTimeoutMs,
    });
  }

  /**
   * GET /api/slack: `slack.host`'s bridge, with the links of the other bridges (`slack.bridges`)
   * added, so every link shows wherever you look; `bridges` lists each one's state.
   */
  async function slackStatus(local) {
    const host = config.slack?.host ?? null;
    const off = (error) => ({ enabled: false, host, ...(error ? { error } : {}), links: [], ended: [] });
    const one = async (b) => {
      if (b === config.self && !slack) return off('Slack links are off on this server (OVERMIND_WEB_SLACK)');
      if (b !== config.self && local) return off(null); // never chain
      const r = await atBridge(b, 'status', null, null, '/api/slack');
      return r.status === 200 ? r.body : off(r.body?.error ?? `HTTP ${r.status} from ${b}`);
    };
    const names = local ? (slack ? [config.self] : []) : allBridges();
    const all = await Promise.all(names.map(async (b) => [b, await one(b)]));
    const primary = all.find(([b]) => b === host)?.[1] ?? all[0]?.[1] ?? off(null);
    if (all.length < 2) return { status: 200, body: primary };
    const rest = all.filter(([, s]) => s !== primary).map(([, s]) => s);
    const ended = [primary, ...rest].flatMap((s) => s.ended ?? []).sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
    return {
      status: 200,
      body: {
        ...primary,
        enabled: all.some(([, s]) => s.enabled),
        links: [primary, ...rest].flatMap((s) => s.links ?? []),
        ended,
        bridges: all.map(([b, s]) => ({ host: b, enabled: !!s.enabled, ...(s.error ? { error: s.error } : {}), socket: s.socket ?? null, bot: s.bot ?? null, spawn: s.spawn ?? null })),
      },
    };
  }

  /**
   * PUT /api/slack/spawn `{ bridge?, spawn: { … } | null }` → that bridge's status: sets its
   * `slack.spawn` (a mention opens a session; null = off) in its config and live at once. Served
   * by the bridge (`bridge`, default `slack.host`); the others proxy there once.
   */
  async function handleSlackSpawn(req, url) {
    const body = await readJsonBody(req);
    const bridge = typeof body?.bridge === 'string' && body.bridge ? body.bridge : config.slack?.host ?? null;
    if (!bridge) return { status: 409, body: { error: 'no server runs Slack links (slack.host)' } };
    if (bridge !== config.self) {
      if (url.searchParams.get('local') === '1') throw new HttpError(`this server is not the Slack bridge ${bridge}`, 400); // never chain
      if (!allBridges().includes(bridge)) throw new HttpError(`unknown Slack bridge: ${bridge}`, 404);
      const peerUrl = config.peers[bridge];
      if (!peerUrl) return { status: 409, body: { error: `Slack bridge "${bridge}" is not a peer with a web URL` } };
      return proxyToPeer(peerUrl, { method: 'PUT', pathname: '/api/slack/spawn', body: JSON.stringify(body), timeoutMs: peerProxyTimeoutMs });
    }
    if (!slack) return { status: 409, body: { error: 'Slack links are off on this server (OVERMIND_WEB_SLACK)' } };
    if (!body || !('spawn' in body)) throw new HttpError('spawn is required: { host, dir, model, minutes, from } or null', 400);
    let spawn;
    try {
      spawn = slackSpawn(body.spawn);
    } catch (err) {
      throw new HttpError(err.message.replace(/^config\./, ''), 400);
    }
    if (spawn) {
      try {
        linkMinutes(spawn.minutes);
      } catch (err) {
        throw new HttpError(`spawn.${err.message}`, 400);
      }
      if (spawn.mode && !MODES.includes(spawn.mode)) throw new HttpError(`spawn.mode must be one of: ${MODES.join(', ')}`, 400);
      if (spawn.host && spawn.host !== config.self && !config.peers[spawn.host]) throw new HttpError(`spawn.host: ${spawn.host} is not this host or a peer with a web URL`, 400);
    }
    if (typeof cli?.configSet !== 'function') throw new HttpError('config writes are not available on this server', 501);
    // Only what is set goes in the file; the rest keeps its default.
    const value = spawn ? Object.fromEntries(Object.entries(spawn).filter(([, v]) => v != null)) : null;
    try {
      await cli.configSet({ key: 'slack.spawn', value, configFile: config.configFile ?? null });
    } catch (err) {
      throw new HttpError(`could not save slack.spawn: ${err?.message ?? err}`, 502);
    }
    // The bridge reads `config.slack` (its settings) on every mention: live from now on.
    config.slack.spawn = spawn;
    return { status: 200, body: { host: config.self, ...(await slack.status()) } };
  }

  async function handleSlack(req, url, action, id = null) {
    const local = url.searchParams.get('local') === '1';
    if (action === 'status') return slackStatus(local);
    const body = await readJsonBody(req);
    const none = { status: 409, body: { error: 'no server runs Slack links (slack.host)' } };
    if (action === 'unlink' || action === 'relink') {
      if (!validLinkId(id)) throw new HttpError('link must look like sl-xxxxxx', 400);
      // A link lives on one bridge: the first that knows it answers.
      const names = local ? (slack ? [config.self] : []) : allBridges();
      if (!names.length) return none;
      let r = null;
      for (const b of names) {
        r = await atBridge(b, action, id, body, url.pathname);
        if (r.status !== 404) break;
      }
      return r;
    }
    // link / reply / a read: the bridge of the session's host. A reply or read from a session here
    // says so, so the bridge checks the pane on this host.
    const fromSession = action === 'reply' || SLACK_READS.has(action);
    const target = fromSession ? replyHost(body) : (typeof body?.host === 'string' && body.host ? body.host : config.self);
    const bridge = bridgeFor(target);
    if (!bridge) return none;
    if (bridge !== config.self && local) {
      // Proxied here by a server that routes differently: refuse rather than link one session twice.
      return slack
        ? { status: 400, body: { error: `sessions on ${target} are linked by the bridge on ${bridge} (slack.bridges) — set slack.bridges.${target} on the server you linked from` } }
        : none;
    }
    const sent = fromSession ? { ...(body ?? {}), host: target } : body;
    return atBridge(bridge, action, null, sent, url.pathname);
  }

  /** POST /api/groups/edit — rename a group / move a session, on the grouping host. */
  async function handleGroupEdit(req, url) {
    const op = groupEditOp(await readJsonBody(req));
    const target = await groupsTarget(url);
    if (target.kind === 'self') {
      try {
        return { status: 200, body: await grouper.edit(op) };
      } catch (err) {
        throw new HttpError(`group edit failed: ${err?.message ?? err}`, err?.refused ? 409 : err?.timedOut ? 504 : 502);
      }
    }
    if (target.kind === 'peer') {
      const r = await proxyToPeer(target.url, { method: 'POST', pathname: '/api/groups/edit', body: JSON.stringify(op), timeoutMs: peerProxyTimeoutMs });
      return { status: r.status, body: r.body };
    }
    throw new HttpError(target.error ?? 'smart grouping is not enabled on this overmind (web.grouping.enabled)', 501);
  }

  /** Serve locally when `host` is self, proxy (once, with ?local=1) when it is a peer. */
  async function forHost({ req, url, host, local, stream = false, streamResponse = false, timeoutMs = peerProxyTimeoutMs, bodyLimit }) {
    const target = resolveHost(host, config);
    if (target.kind === 'unknown') throw new HttpError(`unknown host: ${host}`, 404);
    if (target.kind === 'self') return local();
    if (url.searchParams.get('local') === '1') throw new HttpError(`unknown host: ${host}`, 404); // never chain
    if (streamResponse) {
      // files/raw: the peer's body (any type, any size) comes back unbuffered.
      return streamFromPeer(target.url, {
        pathname: url.pathname,
        search: url.search.replace(/^\?/, ''),
        timeoutMs: peerProxyTimeoutMs,
      });
    }
    if (stream) {
      // Uploads: the raw body goes through unbuffered.
      const proxied = await streamToPeer(target.url, {
        method: req.method,
        pathname: url.pathname,
        search: url.search.replace(/^\?/, ''),
        req,
        timeoutMs: peerUploadTimeoutMs,
      });
      return { status: proxied.status, body: proxied.body };
    }
    const rawBody = req.method === 'POST' || req.method === 'PUT' ? JSON.stringify(await readJsonBody(req, bodyLimit)) : null;
    const proxied = await proxyToPeer(target.url, {
      method: req.method,
      pathname: url.pathname,
      search: url.search.replace(/^\?/, ''),
      body: rawBody,
      timeoutMs,
    });
    return { status: proxied.status, body: proxied.body };
  }

  /** This server's own operator: GET status, POST find-or-start. */
  async function localOperator(req) {
    if (!operator) throw new HttpError('the operator is not available on this server', 501);
    if (req.method === 'GET') return { status: 200, body: await operator.status() };
    try {
      const r = await operator.ensure();
      if (r.started) refreshOvermind();
      return { status: 200, body: r };
    } catch (err) {
      if (err?.status) throw new HttpError(err.message, err.status);
      throw err;
    }
  }

  async function handleMemos(req, url) {
    if (!memos) throw new HttpError('voice memos are not available on this server', 501);
    const method = req.method;
    if (url.pathname === '/api/memos') {
      if (method !== 'GET') throw new HttpError('method not allowed', 405);
      return { status: 200, body: await memos.list() };
    }
    let m = MEMO_SEGMENT_ROUTE.exec(url.pathname);
    if (m) {
      if (method !== 'PUT') throw new HttpError('method not allowed', 405);
      if (!(await transcriber?.enabled())) throw new HttpError('voice memos are off: no transcription key on this server', 501);
      return { status: 200, body: await memos.putSegment(decodeURIComponent(m[1]), Number(m[2]), req) };
    }
    m = MEMO_FINISH_ROUTE.exec(url.pathname);
    if (m) {
      if (method !== 'POST') throw new HttpError('method not allowed', 405);
      const body = await readJsonBody(req);
      return { status: 200, body: await memos.finish(decodeURIComponent(m[1]), body ?? {}) };
    }
    m = MEMO_ROUTE.exec(url.pathname);
    if (!m) throw new HttpError('not found', 404);
    const id = decodeURIComponent(m[1]);
    if (m[2]) {
      if (method !== 'POST') throw new HttpError('method not allowed', 405);
      return { status: 200, body: await memos.retry(id) };
    }
    if (method === 'GET') return { status: 200, body: await memos.get(id) };
    if (method === 'PUT') return { status: 200, body: await memos.rename(id, (await readJsonBody(req))?.title) };
    if (method === 'DELETE') return { status: 200, body: await memos.remove(id) };
    throw new HttpError('method not allowed', 405);
  }

  async function handleApi(req, url) {
    if (url.pathname === '/api/events') {
      if (!events) throw new HttpError('events are not available on this server', 501);
      if (req.method !== 'GET') throw new HttpError('method not allowed', 405);
      // A browser's stream keeps the merged snapshot warm, as its polls did (the ping does it after).
      if (url.searchParams.get('local') !== '1') snapshot?.get().catch(() => {});
      return { take: (res) => events.handle(req, res, url) };
    }

    if (url.pathname === '/api/health') {
      return {
        status: 200,
        body: {
          name,
          version,
          apiVersion: API_VERSION,
          self: config.self,
          uptime: Math.round((Date.now() - startedAt) / 1000),
          now: Date.now(),
          autoName: { ...(config.autoName ?? { enabled: false }), lastRun: autoNamer?.lastRun ?? null },
          grouping: {
            enabled: Boolean(grouper),
            host: grouper ? config.self : (config.grouping?.host ?? null),
            lastRun: grouper?.lastRun ?? null,
          },
          briefs: briefs?.status() ?? { enabled: false },
          inbox: inbox?.status() ?? { enabled: false, host: config.inbox?.host ?? null },
          stacks: stacks?.status() ?? { sync: false, lastSync: null },
          discovery: overmind.status?.() ?? { mode: 'ttl' },
        },
      };
    }

    if (url.pathname === '/api/settings') {
      if (req.method !== 'GET') throw new HttpError('method not allowed', 405);
      return {
        status: 200,
        body: {
          apiVersion: API_VERSION,
          self: config.self,
          hosts: config.hosts,
          quickReplies: config.quickReplies ?? DEFAULT_QUICK_REPLIES,
          models: config.models ?? DEFAULT_MODELS,
          uploads: { maxMB: config.uploads?.maxMB ?? null },
          transcribe: { enabled: Boolean(await transcriber?.enabled()) },
          speak: { enabled: Boolean(await speaker?.enabled()), voice: speaker?.voice ?? null },
          memos: { enabled: Boolean(memos && (await transcriber?.enabled())) },
          operator: { enabled: Boolean(operator), hosts: config.operator?.hosts ?? [config.self] },
          notes: notes ? { enabled: true, name: notes.name ?? null } : { enabled: false },
          focus: { host: config.focus?.host ?? null },
          // `generate`: whether creating a stack calls the model (the CLI's `stacks.enabled`).
          stacks: { enabled: Boolean(stacks), model: config.stacks?.model ?? DEFAULT_STACKS_MODEL, generate: config.stacks?.generate !== false },
        },
      };
    }

    // Voice prompts: always this server (the UI's origin), whichever host the session is on.
    if (url.pathname === '/api/transcribe') {
      if (req.method !== 'POST') throw new HttpError('method not allowed', 405);
      if (!transcriber) throw new HttpError('voice input is not available on this server', 501);
      return { status: 200, body: await transcriber.transcribe(req, url.searchParams.get('hint')) };
    }

    // Voice memos: always this server, like /api/transcribe.
    if (url.pathname === '/api/memos' || url.pathname.startsWith('/api/memos/')) return handleMemos(req, url);

    // Spoken replies (the voice operator): always this server, like /api/transcribe.
    if (url.pathname === '/api/speak') {
      if (req.method !== 'POST') throw new HttpError('method not allowed', 405);
      if (!speaker) throw new HttpError('spoken replies are not available on this server', 501);
      const body = await readJsonBody(req);
      if (typeof body?.text !== 'string' || !body.text.trim()) throw new HttpError('text is required', 400);
      const audio = await speaker.speak(body.text);
      return {
        status: 200,
        headers: { 'content-type': 'audio/mpeg', 'content-length': audio.length, 'cache-control': 'no-store' },
        stream: Readable.from([audio]),
      };
    }

    // The voice operator (GET: is it running; POST: find or start it) — on the first host of
    // web.operator.hosts that answers: this server's own, or a peer's (proxied, ?local=1).
    if (url.pathname === '/api/operator') {
      if (req.method !== 'GET' && req.method !== 'POST') throw new HttpError('method not allowed', 405);
      if (url.searchParams.get('local') === '1') return localOperator(req);
      const tried = [];
      for (const h of config.operator?.hosts ?? [config.self]) {
        if (h === config.self) return localOperator(req);
        if (!config.peers[h]) {
          tried.push(`${h}: not a peer with a web url`);
          continue;
        }
        const r = await proxyToPeer(config.peers[h], {
          method: req.method,
          pathname: '/api/operator',
          search: '',
          body: req.method === 'POST' ? '{}' : null,
          timeoutMs: req.method === 'POST' ? 45000 : 5000,
        });
        // Unreachable (or too old to have an operator): the next host takes over.
        if (r.status === 502 || r.status === 504 || r.status === 404 || r.status === 501) {
          tried.push(`${h}: ${r.body?.error ?? `HTTP ${r.status}`}`);
          continue;
        }
        return r;
      }
      throw new HttpError(`no operator host answered (${tried.join('; ')})`, 503);
    }

    if (url.pathname === '/api/overmind') {
      if (req.method !== 'GET') throw new HttpError('method not allowed', 405);
      return handleOvermind(req, url);
    }

    if (url.pathname === '/api/groups') {
      if (req.method !== 'GET') throw new HttpError('method not allowed', 405);
      return handleGroups(req, url, 'get');
    }

    if (url.pathname === '/api/inbox') {
      if (req.method !== 'GET') throw new HttpError('method not allowed', 405);
      return handleInbox(req, url, 'get');
    }

    if (url.pathname === '/api/inbox/refresh') {
      if (req.method !== 'POST') throw new HttpError('method not allowed', 405);
      return handleInbox(req, url, 'refresh');
    }

    if (url.pathname === '/api/inbox/dismiss') {
      if (req.method !== 'POST') throw new HttpError('method not allowed', 405);
      return handleInbox(req, url, 'dismiss');
    }

    if (url.pathname === '/api/inbox/settings') {
      if (req.method !== 'PUT') throw new HttpError('method not allowed', 405);
      return handleInbox(req, url, 'settings');
    }

    if (url.pathname === '/api/slack/spawn') {
      if (req.method !== 'PUT') throw new HttpError('method not allowed', 405);
      return handleSlackSpawn(req, url);
    }

    if (url.pathname === '/api/slack') {
      if (req.method !== 'GET') throw new HttpError('method not allowed', 405);
      return handleSlack(req, url, 'status');
    }

    if (SLACK_ACTIONS.has(url.pathname)) {
      if (req.method !== 'POST') throw new HttpError('method not allowed', 405);
      return handleSlack(req, url, url.pathname.slice('/api/slack/'.length));
    }

    const su = SLACK_LINK_ACTION_ROUTE.exec(url.pathname);
    if (su) {
      if (req.method !== 'POST') throw new HttpError('method not allowed', 405);
      return handleSlack(req, url, su[2], decodeURIComponent(su[1]));
    }

    if (url.pathname === '/api/groups/edit') {
      if (req.method !== 'POST') throw new HttpError('method not allowed', 405);
      return handleGroupEdit(req, url);
    }

    if (url.pathname === '/api/groups/run') {
      if (req.method !== 'POST') throw new HttpError('method not allowed', 405);
      return handleGroups(req, url, 'run');
    }

    const m = SESSION_ROUTE.exec(url.pathname);
    if (m) {
      const [, rawHost, rawId, action] = m;
      const wantPost = POST_ACTIONS.has(action);
      if (req.method !== (wantPost ? 'POST' : 'GET')) throw new HttpError('method not allowed', 405);
      const id = decodeURIComponent(rawId);
      return forHost({
        req,
        url,
        host: decodeURIComponent(rawHost),
        local: () => localSessionAction({ action, id, url, req }),
      });
    }

    const s = SPAWN_ROUTE.exec(url.pathname);
    if (s) {
      if (req.method !== 'POST') throw new HttpError('method not allowed', 405);
      // A spawn linked to Slack waits for the session to register before it answers.
      const timeoutMs = Math.max(peerProxyTimeoutMs, spawnLinkWaitMs + 30 * 1000);
      return forHost({ req, url, host: decodeURIComponent(s[1]), local: () => localSpawn(req), timeoutMs });
    }

    const a = AUTONAME_ROUTE.exec(url.pathname);
    if (a) {
      if (req.method !== 'POST') throw new HttpError('method not allowed', 405);
      return forHost({
        req,
        url,
        host: decodeURIComponent(a[1]),
        local: async () => {
          await readJsonBody(req);
          if (!autoNamer) throw new HttpError('auto-naming is not available on this server', 501);
          const result = await autoNamer.runOnce('manual');
          refreshOvermind();
          return { status: result.ok ? 200 : 502, body: { host: config.self, ...result } };
        },
      });
    }

    const sd = SPAWN_DIRS_ROUTE.exec(url.pathname);
    if (sd) {
      if (req.method !== 'GET' && req.method !== 'PUT') throw new HttpError('method not allowed', 405);
      const r = await forHost({ req, url, host: decodeURIComponent(sd[1]), local: () => localSpawnDirs(req) });
      // A peer saved its list: rebuild our merged snapshot so it advertises the new one.
      if (req.method === 'PUT' && r.status === 200 && r.body?.saved && decodeURIComponent(sd[1]) !== config.self) {
        await refreshOvermind({ wait: true });
      }
      return r;
    }

    const rp = REPOS_ROUTE.exec(url.pathname);
    if (rp) {
      const action = rp[2] ?? null;
      const allowed = action ? ['POST'] : ['GET', 'PUT'];
      if (!allowed.includes(req.method)) throw new HttpError('method not allowed', 405);
      // A sync of a stale checkout can take minutes: the peer gets as long as the CLI does.
      const timeoutMs = action === 'sync' ? 16 * 60 * 1000 : peerProxyTimeoutMs;
      return forHost({ req, url, host: decodeURIComponent(rp[1]), timeoutMs, local: () => localRepos(req, action) });
    }

    const jb = JOBS_ROUTE.exec(url.pathname);
    if (jb) {
      let jobName = null;
      try {
        jobName = jb[2] == null ? null : decodeURIComponent(jb[2]);
      } catch {
        throw new HttpError('bad job name', 400);
      }
      const action = jb[3] ?? null;
      if (req.method !== (action ? 'POST' : 'GET')) throw new HttpError('method not allowed', 405);
      if (jobName != null && !validJobName(jobName)) throw new HttpError('bad job name', 400);
      const host = decodeURIComponent(jb[1]);
      const r = await forHost({
        req,
        url,
        host,
        timeoutMs: action === 'run' ? JOB_RUN_PROXY_MS : peerProxyTimeoutMs,
        local: () => localJobs(req, jobName, action),
      });
      // A run started a session: show it in the next /api/overmind without waiting a poll.
      if (action === 'run' && r.status === 200) refreshOvermind();
      // Prompt-file editor links are built by the server the browser asked, like the notes'.
      if (!action && r.status === 200 && r.body) {
        const viewer = editorViewer(config, req);
        const withLink = (j) =>
          typeof j?.prompt?.abs === 'string'
            ? {
                ...j,
                prompt: {
                  ...j.prompt,
                  editorUrl: editorUrl(viewer, host, j.prompt.abs, { line: 1 }),
                  rootEditorUrl: editorUrl(viewer, host, j.prompt.root ?? null),
                },
              }
            : j;
        return { ...r, body: jobName == null && Array.isArray(r.body.jobs) ? { ...r.body, jobs: r.body.jobs.map(withLink) } : withLink(r.body) };
      }
      return r;
    }

    const fo = FOCUS_ROUTE.exec(url.pathname);
    if (fo) {
      if (req.method !== 'GET' && req.method !== 'POST') throw new HttpError('method not allowed', 405);
      const host = decodeURIComponent(fo[1]);
      return forHost({ req, url, host, timeoutMs: FOCUS_PROXY_MS, local: () => localFocus(req) });
    }

    const hd = HARNESS_DEFAULTS_ROUTE.exec(url.pathname);
    if (hd) {
      if (req.method !== 'PUT') throw new HttpError('method not allowed', 405);
      return forHost({ req, url, host: decodeURIComponent(hd[1]), local: () => localHarnessDefaults(req) });
    }

    const hr = HARNESSES_ROUTE.exec(url.pathname);
    if (hr) {
      if (req.method !== 'GET') throw new HttpError('method not allowed', 405);
      return forHost({ req, url, host: decodeURIComponent(hr[1]), local: () => localHarnesses(url) });
    }

    const us = USAGE_ROUTE.exec(url.pathname);
    if (us) {
      if (req.method !== 'GET') throw new HttpError('method not allowed', 405);
      return forHost({ req, url, host: decodeURIComponent(us[1]), local: () => localUsage(url) });
    }

    const prr = PR_REVIEW_ROUTE.exec(url.pathname);
    if (prr) {
      const [, rawHost, rawOwner, rawRepo, rawNum, what, rawNote, post] = prr;
      const ref = { owner: decodeURIComponent(rawOwner), repo: decodeURIComponent(rawRepo), number: Number(rawNum) };
      const note = rawNote == null ? null : decodeURIComponent(rawNote);
      const op =
        what === 'diff' ? 'diff' : what === 'ask' ? 'ask' : note == null ? (req.method === 'GET' ? 'list' : 'create') : note === 'handoff' ? 'handoff' : post ? 'post' : req.method === 'DELETE' ? 'remove' : 'update';
      const method = { diff: 'GET', ask: 'POST', list: 'GET', create: 'POST', handoff: 'POST', post: 'POST', remove: 'DELETE', update: 'PUT' }[op];
      if (req.method !== method || ((what === 'diff' || what === 'ask') && note != null)) throw new HttpError('method not allowed', 405);
      if (note != null && op !== 'handoff' && !validNoteId(note)) throw new HttpError('invalid note id', 400);
      return forHost({
        req,
        url,
        host: decodeURIComponent(rawHost),
        timeoutMs: PR_CHECKOUT_PROXY_MS,
        bodyLimit: REVIEW_BODY_LIMIT,
        local: () => localPrReview(req, url, ref, op, note),
      });
    }

    const pr = PRS_ROUTE.exec(url.pathname);
    if (pr) {
      const action = pr[2] ?? null;
      if (req.method !== (action ? 'POST' : 'GET')) throw new HttpError('method not allowed', 405);
      const host = decodeURIComponent(pr[1]);
      const r = action
        ? await forHost({ req, url, host, timeoutMs: PR_CHECKOUT_PROXY_MS, local: () => localPrAction(req, action) })
        : await forHost({ req, url, host, timeoutMs: PRS_PROXY_MS, local: () => localPrs(url) });
      return withPrEditors(r, editorViewer(config, req), host);
    }

    const sc = SCHEDULE_ROUTE.exec(url.pathname);
    if (sc) {
      const [, rawHost, id, action] = sc;
      if (!(action ? ['POST'] : ['GET', 'POST']).includes(req.method)) throw new HttpError('method not allowed', 405);
      return forHost({
        req,
        url,
        host: decodeURIComponent(rawHost),
        timeoutMs: TASKS_PROXY_MS,
        local: () => (action ? localScheduleCancel(id) : req.method === 'POST' ? localScheduleAdd(req) : localSchedule()),
      });
    }

    const tk = TASKS_ROUTE.exec(url.pathname);
    if (tk) {
      const action = tk[2] ?? null;
      if (req.method !== (action ? 'POST' : 'GET')) throw new HttpError('method not allowed', 405);
      const host = decodeURIComponent(tk[1]);
      return forHost({ req, url, host, timeoutMs: TASKS_PROXY_MS, local: () => (action ? localTaskAction(req, action) : localTasks(url)) });
    }

    const u = UPLOAD_ROUTE.exec(url.pathname);
    if (u) {
      if (req.method !== 'POST') throw new HttpError('method not allowed', 405);
      return forHost({
        req,
        url,
        host: decodeURIComponent(u[1]),
        stream: true,
        local: async () => {
          if (!uploader) throw new HttpError('uploads are not available on this server', 501);
          const stored = await uploader.store(req, url.searchParams.get('name'));
          return { status: 200, body: { host: config.self, ...stored } };
        },
      });
    }

    const f = FILES_ROUTE.exec(url.pathname);
    if (f) {
      const [, rawHost, rawId, action] = f;
      if (req.method !== (action === 'raw' ? 'GET' : 'POST')) throw new HttpError('method not allowed', 405);
      const id = decodeURIComponent(rawId);
      return forHost({
        req,
        url,
        host: decodeURIComponent(rawHost),
        streamResponse: action === 'raw',
        local: () => localFiles({ action, id, url, req }),
      });
    }

    const c = COMPLETE_ROUTE.exec(url.pathname);
    if (c) {
      const [, rawHost, rawId] = c;
      if (req.method !== 'GET') throw new HttpError('method not allowed', 405);
      const kind = url.searchParams.get('kind') ?? '';
      if (!COMPLETE_KINDS.has(kind)) throw new HttpError('kind must be "skills", "files" or "brain"', 400);
      const id = decodeURIComponent(rawId);
      return forHost({
        req,
        url,
        host: decodeURIComponent(rawHost),
        local: async () => {
          if (!completer) throw new HttpError('autocomplete is not available on this server', 501);
          const session = await resolveLocalSession(id);
          const cwd = typeof session.cwd === 'string' && session.cwd ? session.cwd : null;
          return { status: 200, body: { host: config.self, id: session.session_id, kind, ...(await completer.list(kind, cwd)) } };
        },
      });
    }

    const d = DIFF_ROUTE.exec(url.pathname);
    if (d) {
      if (req.method !== 'GET') throw new HttpError('method not allowed', 405);
      const id = decodeURIComponent(d[2]);
      return forHost({
        req,
        url,
        host: decodeURIComponent(d[1]),
        local: async () => {
          if (!differ) throw new HttpError('the diff reviewer is not available on this server', 501);
          const session = await resolveLocalSession(id);
          const cwd = typeof session.cwd === 'string' && session.cwd ? session.cwd : null;
          if (d[3] === 'diffs') {
            // Every checkout the session works in: its cwd's, then those of the files it worked on.
            const worked = (await touched?.get(session).catch(() => null))?.worked ?? [];
            const roots = await differ.roots(cwd, worked);
            const all = await differ.diffAll(roots, { since: url.searchParams.get('since') });
            const home = os.homedir();
            const label = (root) => {
              const rel = cwd ? path.relative(cwd, root) : '';
              if (cwd && rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel;
              return root === home ? '~' : root.startsWith(`${home}/`) ? `~/${root.slice(home.length + 1)}` : root;
            };
            if (all.repos) all.repos = all.repos.map((r) => ({ ...r, label: label(r.root) }));
            return { status: 200, body: { host: config.self, id: session.session_id, cwd, ...all } };
          }
          if (!cwd) throw new HttpError('this session has no working directory', 409);
          try {
            const body = await differ.diff(cwd, { base: url.searchParams.get('base'), since: url.searchParams.get('since') });
            return { status: 200, body: { host: config.self, id: session.session_id, ...body } };
          } catch (err) {
            if (err?.status) throw new HttpError(err.message, err.status);
            throw err;
          }
        },
      });
    }

    const rv = REVIEW_ROUTE.exec(url.pathname);
    if (rv) {
      const [, rawHost, rawId, submit, threads, rawTid, reply] = rv;
      const tid = rawTid == null ? null : decodeURIComponent(rawTid);
      const op = submit ? 'submit' : reply ? 'reply' : tid ? (req.method === 'DELETE' ? 'remove' : 'update') : threads ? 'create' : 'list';
      const method = { list: 'GET', create: 'POST', submit: 'POST', reply: 'POST', remove: 'DELETE', update: 'PUT' }[op];
      if (req.method !== method) throw new HttpError('method not allowed', 405);
      if (tid != null && !validThreadId(tid)) throw new HttpError('invalid thread id', 400);
      const id = decodeURIComponent(rawId);
      return forHost({
        req,
        url,
        host: decodeURIComponent(rawHost),
        bodyLimit: REVIEW_BODY_LIMIT,
        local: async () => {
          if (!reviews) throw new HttpError('review comments are not available on this server', 501);
          const body = method === 'POST' || method === 'PUT' ? await readJsonBody(req, REVIEW_BODY_LIMIT) : null;
          const session = await resolveLocalSession(id);
          if (!session.session_id || !SESSION_ID_RE.test(session.session_id)) throw new HttpError('this session has no session id yet', 409);
          try {
            const r =
              op === 'list'
                ? await reviews.list(session)
                : op === 'create'
                  ? await reviews.create(session, body)
                  : op === 'submit'
                    ? await reviews.submit(session, body)
                    : op === 'reply'
                      ? await reviews.reply(session, tid, body)
                      : op === 'remove'
                        ? await reviews.remove(session, tid)
                        : await reviews.update(session, tid, body);
            return { status: 200, body: { host: config.self, id: session.session_id, ...r } };
          } catch (err) {
            if (err?.status) throw new HttpError(err.message, err.status);
            throw err;
          }
        },
      });
    }

    const am = ASK_ROUTE.exec(url.pathname);
    if (am) {
      if (req.method !== 'POST') throw new HttpError('method not allowed', 405);
      const id = decodeURIComponent(am[2]);
      return forHost({
        req,
        url,
        host: decodeURIComponent(am[1]),
        bodyLimit: REVIEW_BODY_LIMIT,
        local: async () => {
          if (!asks) throw new HttpError('side questions are not available on this server', 501);
          const body = await readJsonBody(req, REVIEW_BODY_LIMIT);
          const session = await resolveLocalSession(id);
          if (session.harness && session.harness !== 'claude') throw new HttpError('side questions need a Claude session', 409);
          if (!session.session_id || !SESSION_ID_RE.test(session.session_id)) throw new HttpError('this session has no session id yet', 409);
          const cwd = typeof session.cwd === 'string' && session.cwd ? session.cwd : null;
          if (!cwd) throw new HttpError('this session has no working directory', 409);
          try {
            const root = typeof body?.root === 'string' && path.isAbsolute(body.root) ? body.root : null;
            const file = typeof body?.path === 'string' ? body.path : null;
            const prompt = askPrompt({ ...body, path: file, display: file ? displayPath(root, file, cwd) : null });
            const label = file && Number.isInteger(body.start) ? `${file}:${body.start}${body.end !== body.start ? `–${body.end}` : ''}` : null;
            const ask = asks.start({ cwd, resume: session.session_id, prompt, question: String(body.question).trim(), label });
            return { status: 200, body: { host: config.self, id: session.session_id, ask } };
          } catch (err) {
            if (err?.status) throw new HttpError(err.message, err.status);
            throw err;
          }
        },
      });
    }

    const aim = ASK_ID_ROUTE.exec(url.pathname);
    if (aim) {
      if (req.method !== 'GET' && req.method !== 'DELETE') throw new HttpError('method not allowed', 405);
      const askId = decodeURIComponent(aim[2]);
      if (!validAskId(askId)) throw new HttpError('invalid side question id', 400);
      return forHost({
        req,
        url,
        host: decodeURIComponent(aim[1]),
        local: async () => {
          if (!asks) throw new HttpError('side questions are not available on this server', 501);
          try {
            if (req.method === 'DELETE') return { status: 200, body: { host: config.self, ...asks.cancel(askId) } };
            return { status: 200, body: { host: config.self, ask: asks.get(askId) } };
          } catch (err) {
            if (err?.status) throw new HttpError(err.message, err.status);
            throw err;
          }
        },
      });
    }

    const qm = QUEUE_ROUTE.exec(url.pathname);
    if (qm) {
      const [, rawHost, rawId, pause, rawItem, sub] = qm;
      const itemId = rawItem == null ? null : decodeURIComponent(rawItem);
      const op = pause ? 'pause' : itemId == null ? (req.method === 'GET' ? 'get' : 'add') : sub ?? (req.method === 'DELETE' ? 'remove' : 'edit');
      const method = { get: 'GET', add: 'POST', pause: 'POST', send: 'POST', move: 'POST', remove: 'DELETE', edit: 'PUT' }[op];
      if (req.method !== method) throw new HttpError('method not allowed', 405);
      if (itemId != null && !validItemId(itemId)) throw new HttpError('invalid queue item id', 400);
      const id = decodeURIComponent(rawId);
      return forHost({
        req,
        url,
        host: decodeURIComponent(rawHost),
        local: async () => {
          if (!queue) throw new HttpError('the prompt queue is not available on this server', 501);
          const body = method === 'POST' || method === 'PUT' ? await readJsonBody(req) : null;
          const session = await resolveLocalSession(id);
          try {
            const r =
              op === 'get'
                ? await queue.get(session)
                : op === 'add'
                  ? await queue.add(session, body)
                  : op === 'pause'
                    ? await queue.pause(session, body)
                    : op === 'send'
                      ? await queue.sendNow(session, itemId)
                      : op === 'move'
                        ? await queue.move(session, itemId, body)
                        : op === 'remove'
                          ? await queue.remove(session, itemId)
                          : await queue.edit(session, itemId, body);
            return { status: 200, body: { host: config.self, id: session.session_id, ...r } };
          } catch (err) {
            if (err?.status) throw new HttpError(err.message, err.status);
            throw err;
          }
        },
      });
    }

    const b = BRIEF_ROUTE.exec(url.pathname);
    if (b) {
      const [, rawHost, rawId, regen] = b;
      const allowed = regen ? ['POST'] : ['GET', 'PUT'];
      if (!allowed.includes(req.method)) throw new HttpError('method not allowed', 405);
      const id = decodeURIComponent(rawId);
      const host = decodeURIComponent(rawHost);
      const r = await forHost({
        req,
        url,
        host,
        local: () => localBrief({ action: regen ? 'regenerate' : req.method, id, req }),
      });
      // The serving host knows only its absolute paths; the editor link (local folder vs
      // Remote-SSH with our alias for that host) is built here, for proxied bodies too.
      if (!regen && r.status === 200) return { ...r, body: withBriefEditor(r.body, host, editorViewer(config, req)) };
      return r;
    }

    const sl = STACKS_ROUTE.exec(url.pathname);
    if (sl) {
      const [, rawHost, sync] = sl;
      if (req.method !== (sync ? 'POST' : 'GET')) throw new HttpError('method not allowed', 405);
      const host = decodeURIComponent(rawHost);
      const r = await forHost({ req, url, host, local: () => localStacks({ action: sync ? 'sync' : 'list', req }) });
      return r.status === 200 ? { ...r, body: withStacksEditor(r.body, host, editorViewer(config, req)) } : r;
    }

    const sk = STACK_ROUTE.exec(url.pathname);
    if (sk) {
      const [, rawHost, rawId, sub] = sk;
      const spawn = sub === '/spawn';
      const allowed = sub ? ['POST'] : ['GET', 'PUT', 'DELETE'];
      if (!allowed.includes(req.method)) throw new HttpError('method not allowed', 405);
      const id = decodeURIComponent(rawId);
      if (!STACK_ID_RE.test(id)) throw new HttpError(`invalid stack id: ${id}`, 400);
      const host = decodeURIComponent(rawHost);
      const action = spawn ? 'spawn' : sub === '/rename' ? 'rename' : sub === '/add' ? 'add' : req.method;
      const r = await forHost({
        req,
        url,
        host,
        timeoutMs: spawn ? STACK_SPAWN_PROXY_MS : peerProxyTimeoutMs,
        bodyLimit: STACK_BODY_LIMIT,
        local: () => (spawn ? localStackSpawn({ req, stackId: id }) : action === 'add' ? localStackLink({ req, stackId: id }) : localStacks({ action, id, req })),
      });
      if (r.status !== 200 || action === 'DELETE') return r;
      if (spawn || action === 'add') return { ...r, body: { ...r.body, stack: withStackEditor(r.body?.stack, host, editorViewer(config, req)) } };
      return { ...r, body: withStackEditor(r.body, host, editorViewer(config, req)) };
    }

    const ssp = SESSION_STACK_SPAWN_ROUTE.exec(url.pathname);
    if (ssp) {
      if (req.method !== 'POST') throw new HttpError('method not allowed', 405);
      const host = decodeURIComponent(ssp[1]);
      const id = decodeURIComponent(ssp[2]);
      const local = ssp[3] === 'link' ? () => localStackLink({ req, sessionId: id }) : () => localStackSpawn({ req, sessionId: id });
      const r = await forHost({ req, url, host, timeoutMs: STACK_SPAWN_PROXY_MS, local });
      return r.status === 200 ? { ...r, body: { ...r.body, stack: withStackEditor(r.body?.stack, host, editorViewer(config, req)) } } : r;
    }

    const dm = DORMANT_ROUTE.exec(url.pathname);
    if (dm) {
      const action = dm[2] ?? 'list';
      if (req.method !== (action === 'list' ? 'GET' : 'POST')) throw new HttpError('method not allowed', 405);
      const host = decodeURIComponent(dm[1]);
      return forHost({ req, url, host, timeoutMs: action === 'restore' ? DORMANT_PROXY_MS : peerProxyTimeoutMs, local: () => localDormant(action, req) });
    }

    const n = NOTES_ROUTE.exec(url.pathname);
    if (n) {
      const [, rawHost, action] = n;
      if (req.method !== 'GET') throw new HttpError('method not allowed', 405);
      const host = decodeURIComponent(rawHost);
      const r = await forHost({ req, url, host, streamResponse: action === 'raw', local: () => localNotes(action, url) });
      // Editor links are built by the server the browser asked (its `web.editor` and ssh aliases).
      if (r.status === 200 && r.body && !r.stream) {
        if (action === 'tree') return { ...r, body: { ...r.body, editorUrl: editorUrl(editorViewer(config, req), host, r.body.rootAbs) } };
        if (action === 'file') return { ...r, body: { ...r.body, editorUrl: editorUrl(editorViewer(config, req), host, r.body.abs) } };
      }
      return r;
    }

    throw new HttpError('not found', 404);
  }

  async function localNotes(action, url) {
    if (!notes) throw new HttpError('notes are not configured on this host (web.notes.root)', 501);
    if (action === 'tree') return { status: 200, body: { host: config.self, ...(await notes.tree()) } };
    if (action === 'search') {
      const limit = clampLines(url.searchParams.get('limit'), 50, 1, 200);
      return { status: 200, body: { host: config.self, ...(await notes.search(url.searchParams.get('q'), { limit })) } };
    }
    if (action === 'file') return { status: 200, body: { host: config.self, ...(await notes.file(url.searchParams.get('path'))) } };
    return notes.raw(url.searchParams.get('path'));
  }

  /**
   * Dormant sessions (lib/dormant.mjs): the CLI's JSON passed through. A restore starts agents,
   * like a spawn: an ambiguous target is a 409 with `candidates`, never a guess.
   */
  async function localDormant(action, req) {
    if (!dormant) throw new HttpError('session recovery is not available on this server', 501);
    try {
      if (action === 'list') return { status: 200, body: await dormant.list() };
      const check = validateDormantRequest(await readJsonBody(req), { allowDryRun: action === 'restore', allowAll: action === 'forget' });
      if (action === 'forget') return { status: 200, body: await dormant.forget(check) };
      const report = await dormant.restore(check);
      const restored = Array.isArray(report?.restored) ? report.restored : [];
      const failed = Array.isArray(report?.failed) ? report.failed : [];
      if (!check.dryRun && restored.length) afterRestore();
      if (!restored.length && failed.length) {
        return { status: 502, body: { error: String(failed[0]?.error ?? 'restore failed'), ...report } };
      }
      return { status: 200, body: report };
    } catch (err) {
      if (err instanceof HttpError && err.body) return { status: err.status, body: err.body };
      throw err;
    }
  }

  /** After a restore: the list now (tmux sessions), again as the agents register, then a stack sync. */
  function afterRestore() {
    refreshOvermind();
    DORMANT_SETTLE_MS.forEach((ms, i) => {
      const timer = setTimeout(() => {
        refreshOvermind();
        if (i === DORMANT_SETTLE_MS.length - 1) stacks?.sync('restore').catch(() => {});
      }, ms);
      timer.unref?.();
    });
  }

  /**
   * GET harnesses: what this host can spawn (`overmind harness list --json`), cached
   * HARNESSES_TTL_MS (`?refresh=1` skips it). A CLI without `harness` (older overmind) answers
   * Claude alone, with the configured model list, so the New session form still works.
   */
  let harnessCache = null; // { at, rows }
  async function localHarnesses(url) {
    const refresh = url.searchParams.get('refresh') === '1';
    if (!refresh && harnessCache && Date.now() - harnessCache.at < HARNESSES_TTL_MS) {
      return { status: 200, body: { host: config.self, harnesses: withDefaults(harnessCache.rows), ghIdentities: config.ghIdentities ?? [] } };
    }
    let rows;
    try {
      if (typeof cli?.harnesses !== 'function') throw new Error('no harness support');
      rows = await cli.harnesses();
    } catch {
      rows = [{ id: 'claude', label: 'Claude Code', command: config.claude ?? 'claude', installed: true, models: [] }];
    }
    // Claude's picker: `web.models` when set, else the CLI's (aliases labelled with the newest
    // version Claude Code has used on this host), else the built-in list.
    const configured = config.modelsSet ? config.models : null;
    rows = rows.map((r) =>
      r.id === 'claude' ? { ...r, models: configured ?? (r.models?.length ? r.models : (config.models ?? DEFAULT_MODELS)) } : r,
    );
    harnessCache = { at: Date.now(), rows };
    return { status: 200, body: { host: config.self, harnesses: withDefaults(rows), ghIdentities: config.ghIdentities ?? [] } };
  }

  /**
   * A picked effort must be one the picked model takes, as the CLI checks it: the model's own
   * levels (Codex: per model; '' = Default, the model it starts), else the harness's. Read from
   * this host's harness rows (cached, as GET harnesses). No check when the rows list no levels
   * (a CLI from before per-spawn effort), nor for a shape error (validateSpawnRequest's).
   */
  async function checkEffort(harness, model, effort) {
    if (typeof effort !== 'string' || !/^[a-z]{1,20}$/.test(effort)) return;
    if (!harnessCache || Date.now() - harnessCache.at >= HARNESSES_TTL_MS) await localHarnesses(new URL('http://local/'));
    const row = harnessCache?.rows.find((r) => r.id === (harness || 'claude'));
    if (!Array.isArray(row?.efforts) || !row.efforts.length) return;
    const own = (row.models ?? []).find((m) => m?.id === (model || ''))?.efforts;
    const levels = Array.isArray(own) && own.length ? own : row.efforts;
    if (levels.includes(effort)) return;
    const name = row.label || row.id;
    const who = model ? `${name} model ${model}` : `${name}'s default model`;
    throw new HttpError(`effort "${effort}" is not one ${who} takes — pick one of: ${levels.join(', ')}`, 400);
  }

  // The defaults come from the live config (a PUT changes them at once), the rest from the cache.
  function withDefaults(rows) {
    return rows.map((r) => {
      const d = config.harnessDefaults?.[r.id] ?? {};
      return { ...r, efforts: Array.isArray(r.efforts) ? r.efforts : (DEFAULT_EFFORTS[r.id] ?? []), defaultModel: d.model ?? null, defaultEffort: d.effort ?? null };
    });
  }

  /**
   * PUT harness-defaults `{ harness, model, effort }` → `{ host, harness, model, effort }`: what a
   * spawn of `harness` on this host uses when it picks none (`harnesses.<id>.model` / `.effort`,
   * written through the CLI like spawn dirs). `null` / `""` clears one (the harness's own default).
   */
  async function localHarnessDefaults(req) {
    if (typeof cli?.configSet !== 'function') throw new HttpError('editing defaults is not available on this server', 501);
    const body = await readJsonBody(req);
    const harness = body?.harness;
    if (!HARNESS_IDS.includes(harness)) throw new HttpError(`harness must be one of ${HARNESS_IDS.join(', ')}`, 400);
    const norm = (v) => (v == null ? null : typeof v === 'string' ? v.trim() || null : undefined);
    const model = norm(body?.model);
    const effort = norm(body?.effort);
    if (model === undefined || (model && !/^[A-Za-z0-9._[\]/:-]{1,100}$/.test(model))) {
      throw new HttpError('model must be 1-100 chars of letters, digits, . _ [ ] / : or -', 400);
    }
    if (effort === undefined || (effort && !/^[a-z]{1,20}$/.test(effort))) throw new HttpError('effort must be a lowercase level like "high"', 400);
    try {
      await cli.configSet({ key: `harnesses.${harness}.model`, value: model });
      await cli.configSet({ key: `harnesses.${harness}.effort`, value: effort });
    } catch (err) {
      throw new HttpError(String(err?.message ?? err), err?.timedOut ? 504 : 502);
    }
    config.harnessDefaults = { ...(config.harnessDefaults ?? {}), [harness]: { model, effort } };
    // Default's levels are the default model's: the next GET re-reads them for the new one.
    harnessCache = null;
    return { status: 200, body: { host: config.self, harness, model, effort } };
  }

  /**
   * Editor links for worktrees in a PR answer (each PR's `local.editorUrl`, a checkout's
   * `worktree.editorUrl`), built by the server the browser asked — like the notes and briefs.
   */
  function withPrEditors(r, viewer, host) {
    if (r?.status !== 200 || !r.body || r.stream) return r;
    const body = { ...r.body };
    if (Array.isArray(body.prs)) {
      body.prs = body.prs.map((p) => (p?.local?.worktree ? { ...p, local: { ...p.local, editorUrl: editorUrl(viewer, host, p.local.worktree) } } : p));
    }
    if (body.worktree?.path) body.worktree = { ...body.worktree, editorUrl: editorUrl(viewer, host, body.worktree.path) };
    return { ...r, body };
  }

  /** GET usage: this host's Claude subscription limits (`overmind usage --json`). */
  /** `overmind --local prs --json` on this host (its `gh` login, its checkouts). */
  async function localPrs(url) {
    if (typeof cli?.prs !== 'function') throw new HttpError('pull requests are not available on this server', 501);
    try {
      const prs = await cli.prs({ refresh: url.searchParams.get('refresh') === '1' });
      return { status: 200, body: { host: config.self, ...prs } };
    } catch (err) {
      if (err?.missing) throw new HttpError('this host’s overmind CLI has no `prs` command — update it', 501);
      throw new HttpError(String(err?.message ?? err), err?.timedOut ? 504 : 502);
    }
  }

  /** The PR as this host's `overmind prs` knows it (its clone under the repos roots), or an HttpError. */
  async function findPr({ owner, repo, number }) {
    if (typeof cli?.prs !== 'function') throw new HttpError('pull requests are not available on this server', 501);
    let list;
    try {
      list = await cli.prs({ refresh: false });
    } catch (err) {
      if (err?.missing) throw new HttpError('this host’s overmind CLI has no `prs` command — update it', 501);
      throw new HttpError(String(err?.message ?? err), err?.timedOut ? 504 : 502);
    }
    const lc = (x) => String(x ?? '').toLowerCase();
    const pr = (list?.prs ?? []).find((p) => lc(p.owner) === lc(owner) && lc(p.repo) === lc(repo) && p.number === number);
    if (!pr) throw new HttpError(`${owner}/${repo}#${number} is not in this host’s pull requests`, 404);
    return pr;
  }

  /**
   * The diff reviewer over a PR, with no session and no worktree: the diff from this host's
   * clone (refs fetched into refs/overmind/pr/<n>/…), review notes kept in Overmind (each can be
   * posted to GitHub), side questions in a fresh read-only `claude -p` in the clone, and
   * `handoff`: the notes as the first prompt of a session on the PR's worktree.
   */
  async function localPrReview(req, url, ref, op, noteId) {
    const pr = await findPr(ref);
    const prRef = `${pr.owner}/${pr.repo}#${pr.number}`;
    const repoPath = typeof pr.local?.repoPath === 'string' && path.isAbsolute(pr.local.repoPath) ? pr.local.repoPath : null;
    const fail = (err) => {
      if (err?.status) throw new HttpError(err.message, err.status);
      throw err;
    };
    const info = { owner: pr.owner, repo: pr.repo, number: pr.number, title: pr.title, url: pr.url, author: pr.author, headBranch: pr.headBranch, baseBranch: pr.baseBranch, headOid: pr.headOid ?? null, draft: pr.draft };
    if (op === 'diff') {
      if (!differ?.prDiff) throw new HttpError('the diff reviewer is not available on this server', 501);
      if (!repoPath) throw new HttpError(`no local clone of ${pr.owner}/${pr.repo} on this host — clone it under the overmind repos roots`, 409);
      try {
        const d = await differ.prDiff(repoPath, { number: pr.number, baseBranch: pr.baseBranch, headBranch: pr.headBranch, since: url.searchParams.get('since'), refetch: url.searchParams.get('refetch') === '1' });
        const { unchanged, fingerprint, ...repoDiff } = d;
        const body = { host: config.self, id: null, cwd: repoPath, pr: info, fingerprint, unchanged };
        if (!unchanged) body.repos = [{ ...repoDiff, fingerprint, label: `${pr.owner}/${pr.repo}` }];
        return { status: 200, body };
      } catch (err) {
        return fail(err);
      }
    }
    if (op === 'ask') {
      if (!asks) throw new HttpError('side questions are not available on this server', 501);
      if (!repoPath) throw new HttpError(`no local clone of ${pr.owner}/${pr.repo} on this host`, 409);
      const body = await readJsonBody(req, REVIEW_BODY_LIMIT);
      const head = typeof body?.head === 'string' && SHA_RE.test(body.head) ? body.head : null;
      const base = typeof body?.base === 'string' && SHA_RE.test(body.base) ? body.base : null;
      const context = [
        `This is pull request ${prRef} by ${pr.author}: "${pr.title}" (${pr.url}).`,
        head
          ? `The working tree of this clone is NOT the PR. The PR's code is commit ${head}${base ? `, diffed against ${base} (its merge-base with ${pr.baseBranch})` : ''}: read a file with \`git show ${head}:<path>\`, the change with \`git diff ${base ?? pr.baseBranch}...${head} -- <path>\`.`
          : `The working tree of this clone is NOT the PR; its head is refs/overmind/pr/${pr.number}/head (read files with \`git show refs/overmind/pr/${pr.number}/head:<path>\`).`,
      ].join(' ');
      try {
        const file = typeof body?.path === 'string' ? body.path : null;
        const prompt = askPrompt({ ...body, path: file, display: file, context, readGit: true });
        const label = file && Number.isInteger(body.start) ? `${file}:${body.start}${body.end !== body.start ? `–${body.end}` : ''}` : null;
        const ask = asks.start({ cwd: repoPath, resume: null, prompt, question: String(body.question).trim(), label, tools: PR_ASK_TOOLS });
        return { status: 200, body: { host: config.self, ask } };
      } catch (err) {
        return fail(err);
      }
    }
    if (!prNotes) throw new HttpError('PR review notes are not available on this server', 501);
    const key = { owner: pr.owner, repo: pr.repo, number: pr.number };
    if (op === 'handoff') {
      const body = await readJsonBody(req, REVIEW_BODY_LIMIT);
      const notes = await prNotes.pending(key).catch(fail);
      if (!notes.length) throw new HttpError('no notes to hand over', 409);
      const prompt = notesPrompt(notes, { summary: typeof body?.summary === 'string' ? body.summary : '' });
      return localPrAction(req, 'spawn', { ...body, pr: prRef, prompt });
    }
    try {
      const body = op === 'create' || op === 'update' || op === 'post' ? await readJsonBody(req, REVIEW_BODY_LIMIT) : null;
      const r =
        op === 'list'
          ? await prNotes.list(key)
          : op === 'create'
            ? await prNotes.create(key, body)
            : op === 'update'
              ? await prNotes.update(key, noteId, body)
              : op === 'remove'
                ? await prNotes.remove(key, noteId)
                : await prNotes.post(key, noteId, { headOid: body?.headOid });
      return { status: 200, body: { host: config.self, pr: info, ...r } };
    } catch (err) {
      return fail(err);
    }
  }

  /**
   * POST prs/checkout `{ pr }` → `{ host, worktree }`; POST prs/spawn `{ pr, prompt?, name?,
   * model?, harness? }` → `{ host, worktree, spawn }`: the PR's worktree (made when missing),
   * then a new session there whose first prompt is the PR's context line + `prompt`.
   */
  async function localPrAction(req, action, given = null) {
    if (typeof cli?.prCheckout !== 'function') throw new HttpError('pull requests are not available on this server', 501);
    const body = given ?? (await readJsonBody(req));
    const ref = typeof body?.pr === 'string' ? body.pr.trim() : '';
    if (!PR_REF_RE.test(ref)) throw new HttpError('pr must look like owner/repo#123', 400);
    if (action === 'seen') return localPrSeen(ref);
    let check = null;
    if (action === 'spawn') {
      // Validate before anything is fetched; the real dir is the worktree.
      check = validateSpawnRequest({ ...body, dir: '/' }, { spawnDirs: [] });
      if (!check.ok) throw new HttpError(check.error, 400);
      await checkEffort(check.harness, check.model, check.effort);
    }
    let worktree;
    try {
      worktree = await cli.prCheckout(ref);
    } catch (err) {
      if (err?.missing) throw new HttpError('this host’s overmind CLI has no `pr` command — update it', 501);
      throw new HttpError(String(err?.message ?? err), err?.timedOut ? 504 : 502);
    }
    if (typeof worktree?.path !== 'string' || !path.isAbsolute(worktree.path) || typeof worktree.contextLine !== 'string') {
      throw new HttpError('overmind pr checkout returned no worktree path — update overmind on this host', 502);
    }
    if (action === 'checkout') return { status: 200, body: { host: config.self, worktree } };

    const userPrompt = check.prompt.trim();
    const prompt = userPrompt ? `${worktree.contextLine} ${userPrompt}` : worktree.contextLine;
    const nameGiven = check.nameGiven !== false || !config.autoName?.enabled;
    let result;
    try {
      result = await spawner.spawn({ name: check.name, title: check.title, dir: worktree.path, prompt, nameGiven, model: check.model, effort: check.effort, harness: check.harness, ghIdentity: check.ghIdentity });
    } catch (err) {
      if (err?.status) throw new HttpError(err.message, err.status);
      throw err;
    }
    refreshOvermind();
    if (!nameGiven && spawnNamer && check.harness === 'claude') spawnNamer.schedule(result.tmuxSession).catch(() => {});
    return { status: 200, body: { host: config.self, worktree, spawn: { ok: true, host: config.self, ...result } } };
  }

  /** POST prs/seen `{ pr }` → `{ host, pr, seenAt }`: its @mentions of you so far are seen. */
  async function localPrSeen(ref) {
    if (typeof cli?.prSeen !== 'function') throw new HttpError('pull requests are not available on this server', 501);
    try {
      const r = await cli.prSeen(ref);
      return { status: 200, body: { host: config.self, pr: r?.pr ?? ref, seenAt: r?.seenAt ?? null } };
    } catch (err) {
      if (err?.missing) throw new HttpError('this host’s overmind CLI has no `pr seen` command — update it', 501);
      throw new HttpError(String(err?.message ?? err), err?.timedOut ? 504 : 502);
    }
  }

  /** `overmind --local tasks --json` on this host (its Productive token and organization). */
  async function localTasks(url) {
    if (typeof cli?.tasks !== 'function') throw new HttpError('tasks are not available on this server', 501);
    try {
      const tasks = await cli.tasks({ refresh: url.searchParams.get('refresh') === '1' });
      return { status: 200, body: { host: config.self, ...tasks } };
    } catch (err) {
      if (err?.missing) throw new HttpError('this host’s overmind CLI has no `tasks` command — update it', 501);
      throw new HttpError(String(err?.message ?? err), err?.timedOut ? 504 : 502);
    }
  }

  /**
   * POST tasks/status `{ task, status }` → `{ host, task }`; POST tasks/spawn `{ task, dir,
   * prompt?, name?, model?, harness? }` → `{ host, task, spawn }`: a new session in `dir` (a
   * spawn dir, like a plain spawn) whose first prompt is the task's context line + `prompt`.
   */
  async function localTaskAction(req, action) {
    if (typeof cli?.taskShow !== 'function' || typeof cli?.taskStatus !== 'function') {
      throw new HttpError('tasks are not available on this server', 501);
    }
    const body = await readJsonBody(req);
    const id = taskId(body?.task);
    if (!id) throw new HttpError('task must be a Productive task id or link', 400);
    const cliError = (err) => {
      if (err?.missing) return new HttpError('this host’s overmind CLI has no `task` command — update it', 501);
      return new HttpError(String(err?.message ?? err), err?.timedOut ? 504 : 502);
    };
    if (action === 'status') {
      const status = typeof body?.status === 'string' ? body.status.trim() : '';
      if (!status || status.length > 200) throw new HttpError('status must be a status id or name', 400);
      try {
        const r = await cli.taskStatus(id, status);
        return { status: 200, body: { host: config.self, task: r?.task ?? null } };
      } catch (err) {
        throw cliError(err);
      }
    }

    const roots = spawnRoots(config); // hidden spawn dirs are allowed too
    const check = validateSpawnRequest(body, { spawnDirs: config.spawnDirs.map((d) => d.path) });
    if (!check.ok) throw new HttpError(check.error, 400);
    await checkEffort(check.harness, check.model, check.effort);
    let task;
    try {
      task = await cli.taskShow(id);
    } catch (err) {
      throw cliError(err);
    }
    if (typeof task?.contextLine !== 'string' || !task.contextLine.trim()) {
      throw new HttpError('overmind task show returned no context line — update overmind on this host', 502);
    }
    const userPrompt = check.prompt.trim();
    const prompt = userPrompt ? `${task.contextLine} ${userPrompt}` : task.contextLine;
    const nameGiven = check.nameGiven !== false || !config.autoName?.enabled;
    let result;
    try {
      const dir = await resolveAllowedDir(check.dir, roots);
      result = await spawner.spawn({ name: check.name, title: check.title, dir, prompt, nameGiven, model: check.model, effort: check.effort, harness: check.harness, ghIdentity: check.ghIdentity });
    } catch (err) {
      if (err?.status) throw new HttpError(err.message, err.status);
      throw err;
    }
    refreshOvermind();
    if (!nameGiven && spawnNamer && check.harness === 'claude') spawnNamer.schedule(result.tmuxSession).catch(() => {});
    return { status: 200, body: { host: config.self, task, spawn: { ok: true, host: config.self, ...result } } };
  }

  function scheduleError(err) {
    if (err?.missing) return new HttpError('this host’s overmind CLI has no `schedule` command — update it', 501);
    return new HttpError(String(err?.message ?? err), err?.timedOut ? 504 : 502);
  }

  /** GET schedule → `{ host, entries }` (pending and recent finished; docs/cli.md → Scheduled sessions). */
  async function localSchedule() {
    if (typeof cli?.schedule !== 'function') throw new HttpError('scheduled sessions are not available on this server', 501);
    try {
      return { status: 200, body: { ...(await cli.schedule()), host: config.self } };
    } catch (err) {
      throw scheduleError(err);
    }
  }

  /**
   * POST schedule `{ at | task (+ time), dir, prompt?, name?, model?, harness?, ghIdentity? }` →
   * `{ host, entry }`: a session started later in `dir` (a spawn dir, like a plain spawn) — at `at`,
   * or on the task's start date at `time`.
   */
  async function localScheduleAdd(req) {
    if (typeof cli?.scheduleAdd !== 'function') throw new HttpError('scheduled sessions are not available on this server', 501);
    const body = await readJsonBody(req);
    const at = typeof body?.at === 'string' ? body.at.trim() : '';
    const task = body?.task != null && body.task !== '' ? taskId(body.task) : null;
    const time = typeof body?.time === 'string' ? body.time.trim() : '';
    if (body?.task != null && body.task !== '' && !task) throw new HttpError('task must be a Productive task id or link', 400);
    if (!at === !task) throw new HttpError('say when: at (a time) or task (its start date), not both', 400);
    if (at && !SCHEDULE_AT_RE.test(at)) throw new HttpError('at must be like 2026-10-29T07:30, tomorrow 09:00 or in 2h', 400);
    if (time && (!task || !SCHEDULE_TIME_RE.test(time))) throw new HttpError('time (HH:MM) goes with a task', 400);
    const check = validateSpawnRequest(body, { spawnDirs: config.spawnDirs.map((d) => d.path) });
    if (!check.ok) throw new HttpError(check.error, 400);
    let dir;
    try {
      dir = await resolveAllowedDir(check.dir, spawnRoots(config));
    } catch (err) {
      if (err?.status) throw new HttpError(err.message, err.status);
      throw err;
    }
    try {
      const entry = await cli.scheduleAdd({
        at: at || null,
        task,
        time: time || null,
        dir,
        prompt: check.prompt.trim(),
        name: check.nameGiven ? check.name : null,
        model: check.model || null,
        effort: check.effort || null,
        harness: check.harness,
        ghIdentity: check.ghIdentity,
      });
      return { status: 200, body: { host: config.self, entry } };
    } catch (err) {
      throw scheduleError(err);
    }
  }

  /** POST schedule/:id/cancel → `{ host, id, output }`. */
  async function localScheduleCancel(id) {
    if (typeof cli?.scheduleCancel !== 'function') throw new HttpError('scheduled sessions are not available on this server', 501);
    try {
      return { status: 200, body: { host: config.self, id, output: await cli.scheduleCancel(id) } };
    } catch (err) {
      throw scheduleError(err);
    }
  }

  /** A task id from `123` or its Productive link; null when it is neither. */
  function taskId(v) {
    const s = typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '';
    if (TASK_ID_RE.test(s)) return s;
    return TASK_URL_RE.exec(s)?.[1] ?? null;
  }

  /** GET → this host's focus status; POST `{ on, minutes? }` starts or stops a session. */
  async function localFocus(req) {
    if (!focus) throw new HttpError('focus mode is not available on this server', 501);
    let on = null;
    let minutes = null;
    if (req.method === 'POST') {
      const body = await readJsonBody(req);
      if (typeof body?.on !== 'boolean') throw new HttpError('on must be true or false', 400);
      on = body.on;
      if (body.minutes != null) {
        minutes = Number(body.minutes);
        if (!Number.isInteger(minutes) || minutes < 1 || minutes > 600) throw new HttpError('minutes must be a whole number from 1 to 600', 400);
      }
    }
    try {
      const status = on === null ? await focus.status() : on ? await focus.start(minutes) : await focus.stop();
      return { status: 200, body: { host: config.self, ...status } };
    } catch (err) {
      if (err?.missing) throw new HttpError('the focus CLI is not installed on this host', 501);
      throw new HttpError(String(err?.message ?? err), err?.timedOut ? 504 : 502);
    }
  }

  async function localUsage(url) {
    if (typeof cli?.usage !== 'function') throw new HttpError('usage is not available on this server', 501);
    try {
      const usage = await cli.usage({ refresh: url.searchParams.get('refresh') === '1' });
      return { status: 200, body: { host: config.self, ...usage } };
    } catch (err) {
      throw new HttpError(String(err?.message ?? err), err?.timedOut ? 504 : 502);
    }
  }

  async function localSpawnDirs(req) {
    if (!spawnDirs) throw new HttpError('editing spawn directories is not available on this server', 501);
    try {
      if (req.method === 'GET') return { status: 200, body: await spawnDirs.get() };
      const r = await spawnDirs.put(await readJsonBody(req));
      if (r.body?.saved) await refreshOvermind({ wait: true }); // the next /api/overmind shows the new list
      return r;
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(err?.message ?? String(err), err?.status ?? 502);
    }
  }

  async function localRepos(req, action) {
    if (!repos) throw new HttpError('git repos are not available on this server', 501);
    try {
      if (action === 'sync') return await repos.sync(await readJsonBody(req));
      if (action === 'service') return await repos.setService(await readJsonBody(req));
      if (req.method === 'GET') return { status: 200, body: await repos.get() };
      return await repos.put(await readJsonBody(req));
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(err?.message ?? String(err), err?.status ?? 502);
    }
  }

  async function localJobs(req, name, action) {
    if (!jobs) throw new HttpError('jobs are not available on this server', 501);
    if (action === 'run') return jobs.runNow(name, await readJsonBody(req));
    if (action === 'enabled') return jobs.setEnabled(name, await readJsonBody(req));
    return name == null ? jobs.list() : jobs.show(name);
  }

  /** A live session, or — for GET/PUT — a gone one whose brief file is still there (exact id). */
  async function briefSession(id, { allowGone }) {
    try {
      return { session: await resolveLocalSession(id), id: null };
    } catch (err) {
      if (!allowGone || err?.status !== 404 || !SESSION_ID_RE.test(id)) throw err;
      const text = await briefs.store?.read(id).catch(() => null);
      if (text == null) throw err;
      return { session: null, id };
    }
  }

  async function localBrief({ action, id, req }) {
    if (!briefs) throw new HttpError('session briefs are not available on this server', 501);
    const body = action === 'GET' ? null : await readJsonBody(req);
    const found = await briefSession(id, { allowGone: action !== 'regenerate' });
    const sid = found.session?.session_id ?? found.id;
    if (!sid || !SESSION_ID_RE.test(sid)) throw new HttpError('this session has no session id yet', 409);
    try {
      if (action === 'GET') return { status: 200, body: await briefs.get(sid, found.session) };
      if (action === 'PUT') return { status: 200, body: await briefs.put(sid, body.markdown, found.session) };
      const r = await briefs.regenerate(found.session);
      return { status: 202, body: { host: config.self, id: sid, started: r.started, queued: r.queued, generating: r.generating } };
    } catch (err) {
      if (err?.status === 429) return { status: 429, body: { error: err.message, retryAfterMs: err.retryAfterMs ?? null } };
      if (err?.status) throw new HttpError(err.message, err.status);
      throw err;
    }
  }

  // --- session stacks (lib/stacks.mjs): the CLI's JSON passed through ----------------------
  async function localStacks({ action, id = null, req }) {
    if (!stacks) throw new HttpError('session stacks are not available on this server', 501);
    if (action === 'list') return { status: 200, body: await stacks.list() };
    if (action === 'sync') {
      await readJsonBody(req);
      const body = await stacks.syncNow('manual');
      refreshOvermind();
      return { status: 200, body };
    }
    if (action === 'GET') return { status: 200, body: await stacks.show(id) };
    if (action === 'DELETE') {
      const body = await stacks.remove(id);
      refreshOvermind();
      return { status: 200, body };
    }
    if (action === 'rename') {
      const label = validateStackLabel((await readJsonBody(req))?.label);
      if (!label) throw new HttpError('label must be one non-empty line', 400);
      const body = await stacks.rename(id, label);
      refreshOvermind(); // the label shows on session rows
      return { status: 200, body };
    }
    // PUT
    const edit = validateStackEdit(await readJsonBody(req, STACK_BODY_LIMIT));
    try {
      const body = await stacks.set(id, edit.markdown, edit.expectUpdated);
      refreshOvermind(); // the label shows on session rows
      return { status: 200, body };
    } catch (err) {
      if (err?.status === 409 && err.body) return { status: 409, body: err.body };
      throw err;
    }
  }

  /**
   * A sibling: from a session (`sessionId`: `stack ensure` first — it may create the stack) or
   * from a stack (`stackId`). Spawns with this server's spawner in the source's directory, the
   * stack's context line prepended to the prompt, then adds the new session to the stack in the
   * background once it shows up in `overmind list` (lib/stacks.mjs#join). With `host` (a peer):
   * the peer's `/spawn` route starts it in `dir` (a path there, required) with the stack's
   * `remoteContextLine`, and the join watches that peer's list; the stack stays on this host.
   */
  async function localStackSpawn({ req, sessionId = null, stackId = null }) {
    if (!stacks) throw new HttpError('session stacks are not available on this server', 501);
    const body = await readJsonBody(req);
    const roots = spawnRoots(config);
    const offered = config.spawnDirs.map((d) => d.path);
    const check = validateSpawnRequest(body, { spawnDirs: offered.length ? offered : ['/'] });
    if (!check.ok) throw new HttpError(check.error, 400);
    const requested = typeof body.dir === 'string' && body.dir.trim() ? check.dir : null;
    const label = validateStackLabel(body.label);
    const spawnHost = typeof body.host === 'string' && body.host.trim() ? body.host.trim() : config.self;
    const remote = spawnHost !== config.self;
    if (remote && !config.peers[spawnHost]) throw new HttpError(`unknown host: ${spawnHost} (not a peer with a web url)`, 400);
    if (remote && !requested) throw new HttpError(`dir is required for a sibling on ${spawnHost}`, 400);
    if (!remote) await checkEffort(check.harness, check.model, check.effort); // a peer checks its own

    let stack;
    let created = false;
    let generated = false;
    let dir;
    if (sessionId != null) {
      const source = await resolveLocalSession(sessionId);
      if (!source.session_id || !SESSION_ID_RE.test(source.session_id)) throw new HttpError('this session has no session id yet', 409);
      if (typeof source.cwd !== 'string' || !source.cwd) throw new HttpError('this session has no working directory', 409);
      if (!remote) dir = await resolveStackSpawnDir({ base: source.cwd, requested, roots }); // before any model call
      const out = await stacks.ensure(source.session_id, { label });
      // `ensure --json` is flat: the StackView keys plus `created` (bool: made by this call),
      // `createdAt`, `generated`, `warning` and `stack` (the untouched StackView, whose own
      // `created` is the timestamp). Prefer the nested view; fall back to the flat keys.
      created = Boolean(out?.created);
      generated = Boolean(out?.generated);
      if (out?.stack && typeof out.stack === 'object') stack = out.stack;
      else {
        const { created: _c, generated: _g, createdAt, warning: _w, ...rest } = out ?? {};
        stack = createdAt != null ? { ...rest, created: createdAt } : rest;
      }
    } else {
      stack = await stacks.show(stackId);
      if (!remote) dir = await resolveStackSpawnDir({ base: stack?.absCwd ?? stack?.cwd, requested, roots });
    }
    if (!stack?.id || typeof stack.contextLine !== 'string') throw new HttpError('overmind stack returned no stack id / contextLine — update overmind on this host', 502);
    if (remote && typeof stack.remoteContextLine !== 'string') throw new HttpError('overmind stack returned no remoteContextLine — update overmind on this host', 502);

    // Exactly `core::stack::stack_prompt`: the context line, a space, the trimmed prompt.
    const userPrompt = check.prompt.trim();
    const line = remote ? stack.remoteContextLine : stack.contextLine;
    const prompt = userPrompt ? `${line} ${userPrompt}` : line;
    if (remote) {
      // The peer validates `dir` against its own spawn dirs and names / auto-names the session.
      const proxied = await proxyToPeer(config.peers[spawnHost], {
        method: 'POST',
        pathname: `/api/hosts/${encodeURIComponent(spawnHost)}/spawn`,
        body: JSON.stringify({
          dir: requested,
          prompt,
          ...(check.nameGiven ? { name: check.name } : {}),
          ...(check.title ? { title: check.title } : {}),
          ...(check.model ? { model: check.model } : {}),
          ...(check.effort ? { effort: check.effort } : {}),
          harness: check.harness,
          ...(check.ghIdentity ? { ghIdentity: check.ghIdentity } : {}),
        }),
        timeoutMs: peerProxyTimeoutMs,
      });
      if (proxied.status !== 200) {
        const why = proxied.body?.error ?? `HTTP ${proxied.status}`;
        throw new HttpError(`${spawnHost}: ${why}`, proxied.status >= 500 ? 502 : proxied.status);
      }
      refreshOvermind();
      if (typeof proxied.body?.tmuxSession === 'string') stacks.join(proxied.body.tmuxSession, stack.id, spawnHost);
      return {
        status: 200,
        body: { host: config.self, stack, created: Boolean(created), generated: Boolean(generated), spawn: { ok: true, ...proxied.body, host: spawnHost } },
      };
    }
    const nameGiven = check.nameGiven !== false || !config.autoName?.enabled;
    let result;
    try {
      result = await spawner.spawn({ name: check.name, title: check.title, dir, prompt, nameGiven, model: check.model, effort: check.effort, harness: check.harness, ghIdentity: check.ghIdentity });
    } catch (err) {
      if (err?.status) throw new HttpError(err.message, err.status);
      throw err;
    }
    refreshOvermind();
    if (!nameGiven && check.prompt.trim() && spawnNamer && check.harness === 'claude') spawnNamer.schedule(result.tmuxSession).catch(() => {});
    stacks.join(result.tmuxSession, stack.id);
    return {
      status: 200,
      body: { host: config.self, stack, created: Boolean(created), generated: Boolean(generated), spawn: { ok: true, host: config.self, ...result } },
    };
  }

  /**
   * Put an existing session into a stack after the fact. Body `{ session, host? }`: the session to
   * add (a full session id; `host`: the peer it runs on, default this one). Into a stack
   * (`stackId`, …/stacks/:id/add), or around a session of this host (`sessionId`,
   * …/sessions/:id/stack/link: `stack ensure` first — it may create the stack, `label` naming it).
   */
  async function localStackLink({ req, sessionId = null, stackId = null }) {
    if (!stacks) throw new HttpError('session stacks are not available on this server', 501);
    const body = await readJsonBody(req);
    const other = typeof body?.session === 'string' ? body.session.trim() : '';
    if (!SESSION_ID_RE.test(other)) throw new HttpError('session must be a session id', 400);
    const onHost = typeof body.host === 'string' && body.host.trim() ? body.host.trim() : config.self;
    if (onHost !== config.self && !config.peers[onHost]) throw new HttpError(`unknown host: ${onHost} (not a peer with a web url)`, 400);
    const label = validateStackLabel(body.label);
    let id = stackId;
    let created = false;
    let generated = false;
    if (sessionId != null) {
      const source = await resolveLocalSession(sessionId);
      if (!source.session_id || !SESSION_ID_RE.test(source.session_id)) throw new HttpError('this session has no session id yet', 409);
      if (source.session_id === other && onHost === config.self) throw new HttpError('a session cannot be linked to itself', 400);
      const out = await stacks.ensure(source.session_id, { label });
      created = Boolean(out?.created);
      generated = Boolean(out?.generated);
      id = out?.stack?.id ?? out?.id;
      if (!id) throw new HttpError('overmind stack returned no stack id — update overmind on this host', 502);
    }
    const stack = await stacks.add(id, other, onHost === config.self ? undefined : onHost);
    refreshOvermind(); // the stack shows on both rows
    return { status: 200, body: { host: config.self, stack, created, generated } };
  }

  async function localFiles({ action, id, url, req }) {
    if (!files) throw new HttpError('file preview is not available on this server', 501);
    const body = action === 'raw' ? null : await readJsonBody(req);
    const session = await resolveLocalSession(id);
    const cwd = typeof session.cwd === 'string' && session.cwd ? session.cwd : null;
    if (action === 'stat') return { status: 200, body: { host: config.self, id: session.session_id, ...(await files.stat(body.paths, cwd, { session })) } };
    if (action === 'open') return { status: 200, body: { host: config.self, ...(await files.open(body.path, cwd, { session })) } };
    if (action === 'plain') return { status: 200, body: { host: config.self, ...(await files.plainModules(body.path, cwd, { session })) } };
    const download = ['1', 'true'].includes(url.searchParams.get('download') ?? '');
    return files.raw(url.searchParams.get('path'), cwd, { download, session });
  }

  handleApi.refreshOvermind = refreshOvermind;
  /**
   * A discovery watcher signal (lib/watch.mjs): mark the local list dirty, rebuild when it is due.
   * Degraded, every tick lists anyway (`force: !watched()`): a poke would only add a list.
   */
  handleApi.discoveryChanged = (cls) => {
    const at = overmind.signal?.(cls);
    if (at != null && watched()) snapshot?.poke(at);
    // A peer relaying our stream rebuilds its merged list sooner (lib/events.mjs).
    if (cls === 'fast') events?.publish('discovery');
  };
  /** A peer's discovery saw a change: rebuild the merged list soon (its own list runs first). */
  handleApi.peerChanged = () => snapshot?.poke(Date.now() + 500);
  /**
   * For each ping of the event stream: keep the merged snapshot warm while a browser streams, and
   * hand its clocks to the UI ("checked Xs ago" moves without a refetch).
   */
  handleApi.streamClocks = ({ warm = false } = {}) => {
    if (warm) snapshot?.get().catch(() => {});
    const body = snapshot?.peek();
    if (!body) return {};
    return { snapshotAt: body.snapshotAt, fetchedAt: Object.fromEntries((body.hosts ?? []).map((h) => [h.name, h.fetchedAt ?? null])) };
  };
  /** A fresh merged overmind, built once — what the grouper feeds `overmind group`. Doesn't warm the snapshot. */
  handleApi.buildOvermind = () => buildOvermind({ force: true });
  /** The warm snapshot if someone is watching, else null — for cheap change checks. */
  handleApi.peekOvermind = () => snapshot?.peek() ?? null;
  handleApi.stop = () => snapshot?.stop();
  return handleApi;
}
