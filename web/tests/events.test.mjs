// Change events (#40): GET /api/events, its topics, and the peer relay.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createApi } from '../lib/api.mjs';
import { createHttpServer } from '../lib/app.mjs';
import { normalizeConfig } from '../lib/config.mjs';
import { chatTopic, createEvents, createPeerRelay, createSseParser, frame, overmindChanges, overmindKey } from '../lib/events.mjs';
import { createPromptQueue } from '../lib/queue.mjs';
import { createSnapshot } from '../lib/snapshot.mjs';

function fakeTimers() {
  const timers = [];
  return {
    setTimer: (fn, ms) => {
      const t = { fn, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimer: (t) => t && (t.cleared = true),
    flush: () => {
      const due = timers.filter((t) => !t.cleared);
      timers.length = 0;
      for (const t of due) t.fn();
    },
    pending: () => timers.filter((t) => !t.cleared),
  };
}

function fakeRes() {
  const res = new EventEmitter();
  res.chunks = [];
  res.writeHead = (status, headers) => Object.assign(res, { status, headers });
  res.write = (s) => void res.chunks.push(s);
  res.end = () => void (res.ended = true);
  res.events = () => {
    const out = [];
    const parse = createSseParser((e) => out.push(e));
    parse(res.chunks.join(''));
    return out;
  };
  return res;
}

function hub(opts = {}) {
  const t = fakeTimers();
  let beat = null;
  const events = createEvents({
    self: 'laptop',
    now: () => 42,
    setTimer: t.setTimer,
    clearTimer: t.clearTimer,
    setRepeat: (fn) => (beat = { fn }),
    clearRepeat: () => (beat = null),
    ...opts,
  });
  const open = (search = '') => {
    const res = fakeRes();
    events.handle({ socket: null }, res, new URL(`http://x/api/events${search}`));
    return res;
  };
  return { events, t, open, ping: () => beat?.fn(), beating: () => Boolean(beat) };
}

test('a stream opens with retry + hello; changes are coalesced per topic; pings carry the clocks and a changed `live`', () => {
  let live = ['laptop'];
  const { events, t, open, ping, beating } = hub({ live: () => live, pingData: () => ({ snapshotAt: 7 }) });
  assert.equal(beating(), false);
  const res = open();
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'text/event-stream; charset=utf-8');
  assert.match(res.chunks[0], /^retry: 3000\n/);
  assert.deepEqual(res.events(), [{ event: 'hello', data: { self: 'laptop', live: ['laptop'], at: 42 } }]);
  assert.equal(beating(), true);

  events.publish('overmind');
  events.publish('overmind');
  events.publish(chatTopic('laptop', 's1'));
  assert.equal(t.pending().length, 2);
  t.flush();
  assert.deepEqual(res.events().slice(1).map((e) => e.data.topic), ['overmind', 'chat:laptop/s1']);

  ping();
  assert.deepEqual(res.events().at(-1), { event: 'ping', data: { at: 42, snapshotAt: 7 } });
  live = ['laptop', 'workstation'];
  ping();
  assert.deepEqual(res.events().slice(-2).map((e) => e.event), ['live', 'ping']);
  assert.deepEqual(res.events().at(-2).data, { live: ['laptop', 'workstation'] });

  res.emit('close');
  assert.equal(beating(), false);
  assert.deepEqual(events.count(), { all: 0, browsers: 0 });
  events.publish('overmind'); // nobody listening: nothing scheduled
  assert.equal(t.pending().length, 0);
});

test('a `?local=1` stream (a peer relaying ours) never gets relayed topics, and is not counted as a browser', () => {
  const { events, t, open } = hub();
  const counts = [];
  events.onBrowsers((n) => counts.push(n));
  const browser = open();
  const peer = open('?local=1');
  assert.deepEqual(events.count(), { all: 2, browsers: 1 });
  events.publish('chat:workstation/s9', { local: false });
  events.publish('chat:laptop/s1');
  t.flush();
  const topics = (r) => r.events().filter((e) => e.event === 'change').map((e) => e.data.topic);
  assert.deepEqual(topics(browser), ['chat:workstation/s9', 'chat:laptop/s1']);
  assert.deepEqual(topics(peer), ['chat:laptop/s1']);
  browser.emit('close');
  peer.emit('close');
  assert.deepEqual(counts, [1, 0]);
});

test('overmindChanges: clocks are no change; a changed row names its chat; rows that appear or go too', () => {
  const body = (sessions, at = 1, fetchedAt = 1) => ({ self: 'laptop', snapshotAt: at, hosts: [{ name: 'laptop', fetchedAt, ok: true, sessions }] });
  const a = { session_id: 'a', status: 'idle' };
  const b = { session_id: 'b', status: 'busy' };
  assert.deepEqual(overmindChanges(null, body([a])), []);
  assert.deepEqual(overmindChanges(body([a, b]), body([a, b], 99, 98)), []);
  assert.deepEqual(overmindChanges(body([a, b]), body([a, { ...b, status: 'waiting' }])), ['overmind', 'chat:laptop/b']);
  assert.deepEqual(overmindChanges(body([a]), body([b])), ['overmind', 'chat:laptop/b', 'chat:laptop/a']);
  // A host-level field other than its clock counts.
  assert.notEqual(overmindKey(body([a])), overmindKey({ ...body([a]), hosts: [{ ...body([a]).hosts[0], ok: false }] }));
});

test('the SSE parser: split frames across chunks, comments, multi-line data, text data', () => {
  const out = [];
  const parse = createSseParser((e) => out.push(e));
  const text = `: hi\n\n${frame('change', { topic: 'overmind' })}event: x\ndata: a\ndata: b\n\n`;
  parse(text.slice(0, 20));
  parse(text.slice(20));
  assert.deepEqual(out, [
    { event: 'change', data: { topic: 'overmind' } },
    { event: 'x', data: 'a\nb' },
  ]);
});

test('the peer relay: held while a browser streams; the peer\'s chat topics relayed, its discovery a rebuild; live follows its hello; reconnects with backoff', async () => {
  const t = fakeTimers();
  const published = [];
  const discovered = [];
  let liveChanges = 0;
  let answer = 'ok';
  let current = null;
  const tick = () => new Promise((r) => setImmediate(r));
  const relay = createPeerRelay({
    peers: { workstation: 'http://ws:7878' },
    open: async () => {
      if (answer !== 'ok') return { status: 502 };
      current = new EventEmitter();
      current.destroy = () => current.emit('close');
      return { status: 200, stream: current };
    },
    publish: (topic, o) => published.push([topic, o]),
    onDiscovery: (h) => discovered.push(h),
    onLive: () => (liveChanges += 1),
    setTimer: t.setTimer,
    clearTimer: t.clearTimer,
  });
  relay.want(true);
  await tick();
  assert.equal(relay.isLive('workstation'), false); // open, no hello yet
  current.emit('data', frame('hello', { self: 'workstation', live: ['workstation'], at: 1 }));
  assert.equal(relay.isLive('workstation'), true);
  current.emit('data', frame('change', { topic: 'chat:workstation/s1' }) + frame('change', { topic: 'discovery' }) + frame('change', { topic: 'overmind' }));
  current.emit('data', frame('change', { topic: 'chat:laptop/s2' })); // not the peer's own: dropped
  assert.deepEqual(published, [['chat:workstation/s1', { local: false }]]);
  assert.deepEqual(discovered, ['workstation']);

  // The peer goes: not live, a retry after the backoff; a failed retry backs off further.
  answer = 'down';
  const before = liveChanges;
  current.emit('close');
  assert.equal(relay.isLive('workstation'), false);
  assert.equal(liveChanges, before + 1);
  const retry = t.pending().find((x) => x.ms === 2000);
  assert.ok(retry, 'a retry in 2s');
  retry.fn();
  await tick();
  assert.ok(t.pending().some((x) => x.ms === 4000), 'then 4s');

  // A peer whose own watcher is degraded says so: connected but not live.
  answer = 'ok';
  t.pending().find((x) => x.ms === 4000).fn();
  await tick();
  current.emit('data', frame('hello', { self: 'workstation', live: [], at: 1 }));
  assert.equal(relay.isLive('workstation'), false);
  current.emit('data', frame('live', { live: ['workstation'] }));
  assert.equal(relay.isLive('workstation'), true);

  // No ping for staleMs: dropped and retried.
  const watchdog = t.pending().find((x) => x.ms === 70_000);
  watchdog.fn();
  assert.equal(relay.isLive('workstation'), false);

  relay.want(false);
  assert.equal(t.pending().filter((x) => x.ms <= 30_000).length, 0);
});

test('snapshot onBuilt gets the previous and the new body', async () => {
  const seen = [];
  let n = 0;
  const snap = createSnapshot({ build: async () => ({ n: ++n }), onBuilt: (p, b) => seen.push([p?.n ?? null, b.n]), setTimer: () => null, clearTimer: () => {} });
  await snap.get();
  await snap.refresh();
  assert.deepEqual(seen, [[null, 1], [1, 2]]);
});

test('the prompt queue reports the sessions whose queue a saved change touched', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'overmind-events-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const changed = [];
  const SID = 'aaaaaaaa-0000-0000-0000-000000000001';
  const session = { session_id: SID, status: 'busy', updated_at: 1, backend: 'tmux' };
  const q = createPromptQueue({ file: path.join(dir, 'q.json'), listSessions: async () => [session], send: async () => {}, onChange: (sid) => changed.push(sid) });
  const { item } = await q.add(session, { text: 'one' });
  await q.edit(session, item.id, { text: 'ONE' });
  await q.remove(session, item.id);
  assert.deepEqual(changed, [SID, SID, SID]);
});

test('HTTP: GET /api/events streams hello, then the topics a snapshot rebuild changed; 501 without a hub', async (t) => {
  const config = normalizeConfig({ self: 'laptop' }, { env: {}, home: '/home/tester' });
  let status = 'idle';
  const overmind = { localHost: async () => ({ name: 'laptop', ok: true, fetchedAt: Date.now(), sessions: [{ session_id: 's1', status }] }) };
  const events = createEvents({ self: 'laptop', coalesceMs: 1 });
  t.after(() => events.stop());
  const api = createApi({ config, overmind, backend: {}, transcripts: {}, spawner: {}, events, overmindRefreshMs: 60_000 });
  t.after(() => api.stop());
  const server = createHttpServer({ handleApi: api, uiDir: null });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  const got = [];
  const ac = new AbortController();
  t.after(() => ac.abort());
  const res = await fetch(`${base}/api/events`, { signal: ac.signal });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const parse = createSseParser((e) => got.push(e));
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  const until = async (pred) => {
    while (!pred()) {
      const { value, done } = await reader.read();
      if (done) throw new Error('stream ended');
      parse(dec.decode(value, { stream: true }));
    }
  };
  await until(() => got.length >= 1);
  assert.equal(got[0].event, 'hello');
  assert.equal(events.count().browsers, 1);

  // The stream warmed the snapshot; a rebuild that changed the row publishes overmind + its chat.
  while (!api.peekOvermind()) await new Promise((r) => setTimeout(r, 5));
  status = 'busy';
  api.peerChanged(); // a rebuild in 500 ms, as a peer's discovery change asks
  await until(() => got.some((e) => e.event === 'change' && e.data.topic === 'chat:laptop/s1'));
  assert.ok(got.some((e) => e.event === 'change' && e.data.topic === 'overmind'));

  const off = createApi({ config, overmind, backend: {}, transcripts: {}, spawner: {}, warmOvermind: false });
  t.after(() => off.stop());
  await assert.rejects(off(new Request(`${base}/api/events`), new URL(`${base}/api/events`)), { status: 501 });
});
