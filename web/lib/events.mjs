// Server-sent change events (#40): one stream per browser at GET /api/events, so the UI refetches
// when something changed instead of polling every few seconds.
//
// The stream carries invalidations, not data: `change` names a topic and the UI refetches it with
// the same request it polls with (deltas, #37). Topics:
//   overmind              the merged session list changed (beyond its clocks)
//   chat:<host>/<id>      a session's chat changed: its transcript, its prompt queue or its row
//   discovery             (peers only) this host's discovery saw a change; the relaying server
//                         rebuilds its merged list sooner
// Other events:
//   hello  { self, live, at }  on connect; `live` = the hosts whose chat changes reach this stream
//          (this host when its discovery watcher is healthy, each peer whose stream is relayed)
//   live   { live }            `live` changed
//   ping   { at, snapshotAt, fetchedAt }   every `heartbeatMs`: dead streams get noticed, proxies keep
//          the connection, and the UI's "checked Xs ago" clocks move without a refetch
//
// A stream opened with `?local=1` (a peer relaying ours) gets only this host's own topics, so two
// servers relaying each other never loop.

const HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache, no-transform',
  connection: 'keep-alive',
  'x-accel-buffering': 'no',
};

/** One SSE frame. */
export const frame = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

/**
 * @param {object} deps
 *   self         this host's name
 *   live         () => string[]: the hosts whose chat changes this server publishes now
 *   pingData     () => object merged into each ping (the snapshot's clocks); called while streams are open
 *   heartbeatMs  ping interval
 *   coalesceMs   one `change` per topic per window
 */
export function createEvents({
  self,
  live = () => [self],
  pingData = () => ({}),
  heartbeatMs = 25_000,
  coalesceMs = 150,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  setRepeat = setInterval,
  clearRepeat = clearInterval,
  log = () => {},
}) {
  const clients = new Set(); // { res, local }
  const pending = new Map(); // topic -> { timer, local }
  const listeners = new Set(); // (count of browser streams) => void
  let beat = null;
  let lastLive = null;

  const browsers = () => [...clients].filter((c) => !c.local).length;
  const liveKey = (l) => JSON.stringify([...l].sort());

  function write(c, text) {
    try {
      c.res.write(text);
    } catch {
      drop(c);
    }
  }

  function broadcast(event, data) {
    const text = frame(event, data);
    for (const c of clients) write(c, text);
  }

  function drop(c) {
    if (!clients.delete(c)) return;
    if (!clients.size) {
      clearRepeat(beat);
      beat = null;
    }
    if (!c.local) for (const fn of listeners) fn(browsers());
  }

  /** Re-send `live` when it changed since the last hello / live / ping. */
  function checkLive() {
    const l = live();
    const k = liveKey(l);
    if (k === lastLive) return;
    lastLive = k;
    broadcast('live', { live: l });
  }

  function ping() {
    checkLive();
    let extra = {};
    try {
      extra = pingData() ?? {};
    } catch (err) {
      log(`[events] ping data: ${err?.message ?? err}`);
    }
    broadcast('ping', { at: now(), ...extra });
  }

  /** GET /api/events: hold the response open until the client goes. */
  function handle(req, res, url) {
    const local = url?.searchParams?.get('local') === '1';
    req.socket?.setTimeout?.(0);
    req.socket?.setNoDelay?.(true);
    req.socket?.setKeepAlive?.(true);
    res.writeHead(200, HEADERS);
    const c = { res, local };
    clients.add(c);
    const l = live();
    lastLive = liveKey(l);
    // `retry`: EventSource's own reconnect delay (the UI runs its own backoff, this is a floor).
    res.write(`retry: 3000\n${frame('hello', { self, live: l, at: now() })}`);
    res.on('close', () => drop(c));
    res.on('error', () => drop(c));
    if (!beat) {
      beat = setRepeat(ping, heartbeatMs);
      beat?.unref?.();
    }
    if (!local) for (const fn of listeners) fn(browsers());
  }

  /**
   * `topic` changed. Coalesced per topic for `coalesceMs`. `local: false` marks a topic relayed
   * from a peer: never sent on to a `?local=1` stream.
   */
  function publish(topic, { local = true } = {}) {
    if (!clients.size || typeof topic !== 'string' || !topic) return;
    const p = pending.get(topic);
    if (p) {
      p.local &&= local;
      return;
    }
    const entry = { local, timer: null };
    entry.timer = setTimer(() => {
      pending.delete(topic);
      const text = frame('change', { topic });
      for (const c of clients) if (entry.local || !c.local) write(c, text);
    }, coalesceMs);
    entry.timer?.unref?.();
    pending.set(topic, entry);
  }

  /** `fn(n)` whenever the number of browser streams (not `?local=1` relays) changes. */
  function onBrowsers(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function stop() {
    clearRepeat(beat);
    beat = null;
    for (const p of pending.values()) clearTimer(p.timer);
    pending.clear();
    for (const c of [...clients]) {
      clients.delete(c);
      try {
        c.res.end();
      } catch {
        /* gone */
      }
    }
  }

  return {
    handle,
    publish,
    checkLive,
    onBrowsers,
    stop,
    /** Open streams: all, and those of browsers (not peer relays). */
    count: () => ({ all: clients.size, browsers: browsers() }),
    // tests
    _broadcast: broadcast,
  };
}

/** The topic for one session's chat. */
export const chatTopic = (host, id) => `chat:${host}/${id}`;

/**
 * What changed between two merged overminds, as topics: `overmind` when anything but the clocks
 * moved (the UI's overmindKey: `snapshotAt` and each host's `fetchedAt` are clocks), and the chat
 * topic of every session whose row changed, appeared or went. `prev` null: nothing (first build).
 */
export function overmindChanges(prev, next) {
  if (!prev || !next) return [];
  if (overmindKey(prev) === overmindKey(next)) return [];
  const rows = (o) => {
    const m = new Map();
    for (const h of o.hosts ?? []) for (const s of h.sessions ?? []) if (s?.session_id) m.set(chatTopic(h.name, s.session_id), JSON.stringify(s));
    return m;
  };
  const a = rows(prev);
  const b = rows(next);
  const topics = ['overmind'];
  for (const [t, v] of b) if (a.get(t) !== v) topics.push(t);
  for (const t of a.keys()) if (!b.has(t)) topics.push(t);
  return topics;
}

/** Mirrors web/ui/src/lib/sessions.ts#overmindKey. */
export function overmindKey(o) {
  const { snapshotAt: _at, hosts = [], ...rest } = o ?? {};
  return JSON.stringify([rest, hosts.map(({ fetchedAt: _f, ...h }) => h)]);
}

/** Parse an SSE byte stream into `{ event, data }` (data JSON-parsed when it parses). */
export function createSseParser(onEvent) {
  let buf = '';
  return (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n\n')) !== -1) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      let event = 'message';
      const data = [];
      for (const line of block.split('\n')) {
        if (!line || line.startsWith(':')) continue;
        const c = line.indexOf(':');
        const field = c === -1 ? line : line.slice(0, c);
        const value = c === -1 ? '' : line.slice(c + 1).replace(/^ /, '');
        if (field === 'event') event = value;
        else if (field === 'data') data.push(value);
      }
      if (!data.length) continue;
      const raw = data.join('\n');
      let parsed = raw;
      try {
        parsed = JSON.parse(raw);
      } catch {
        /* keep text */
      }
      onEvent({ event, data: parsed });
    }
  };
}

/**
 * Relay each peer's `/api/events?local=1` into this server's stream while a browser is connected:
 * its chat topics as they are, its `discovery` as `onDiscovery(host)` (rebuild the merged list
 * sooner). A peer is live while its stream is open, its hello said its own chat changes flow, and
 * a ping arrived within `staleMs`. Reconnects with backoff.
 *
 * @param open  (host, baseUrl) => Promise<{ status, stream? }> — lib/peers.mjs#streamFromPeer
 */
export function createPeerRelay({
  peers, // { [host]: baseUrl }
  open,
  publish,
  onDiscovery = () => {},
  onLive = () => {},
  staleMs = 70_000,
  minBackoffMs = 2000,
  maxBackoffMs = 30_000,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  log = () => {},
}) {
  const links = new Map(); // host -> { stream, live, retry, backoff, watchdog }
  let wanted = false;

  const isLive = (host) => Boolean(links.get(host)?.live);

  function setLive(link, v) {
    if (link.live === v) return;
    link.live = v;
    onLive();
  }

  function close(host) {
    const link = links.get(host);
    if (!link) return;
    clearTimer(link.retry);
    clearTimer(link.watchdog);
    link.retry = link.watchdog = null;
    try {
      link.stream?.destroy?.();
    } catch {
      /* gone */
    }
    link.stream = null;
    setLive(link, false);
  }

  function later(host) {
    const link = links.get(host);
    if (!link || !wanted) return;
    clearTimer(link.retry);
    link.retry = setTimer(() => connect(host), link.backoff);
    link.retry?.unref?.();
    link.backoff = Math.min(maxBackoffMs, link.backoff * 2);
  }

  function feed(host) {
    const link = links.get(host);
    clearTimer(link.watchdog);
    link.watchdog = setTimer(() => {
      log(`[events] ${host}: no ping in ${staleMs / 1000}s, reconnecting`);
      close(host);
      later(host);
    }, staleMs);
    link.watchdog?.unref?.();
  }

  async function connect(host) {
    if (!wanted) return;
    const link = links.get(host) ?? { stream: null, live: false, retry: null, backoff: minBackoffMs, watchdog: null };
    links.set(host, link);
    if (link.stream) return;
    let r;
    try {
      r = await open(host, peers[host]);
    } catch (err) {
      r = { status: 502, body: { error: err?.message } };
    }
    if (!wanted) {
      r?.stream?.destroy?.();
      return;
    }
    if (r?.status !== 200 || !r.stream) {
      r?.stream?.destroy?.();
      later(host);
      return;
    }
    link.stream = r.stream;
    r.stream.setEncoding?.('utf8');
    const parse = createSseParser(({ event, data }) => {
      feed(host);
      if (event === 'hello' || event === 'live') {
        link.backoff = minBackoffMs;
        setLive(link, Array.isArray(data?.live) && data.live.includes(host));
      } else if (event === 'change' && typeof data?.topic === 'string') {
        if (data.topic === 'discovery') onDiscovery(host);
        else if (data.topic.startsWith(`chat:${host}/`)) publish(data.topic, { local: false });
      }
    });
    feed(host);
    r.stream.on('data', (chunk) => parse(String(chunk)));
    const gone = () => {
      if (link.stream !== r.stream) return;
      link.stream = null;
      clearTimer(link.watchdog);
      setLive(link, false);
      later(host);
    };
    r.stream.on('end', gone);
    r.stream.on('close', gone);
    r.stream.on('error', gone);
  }

  /** Hold the peer streams while `on` (a browser is connected), drop them otherwise. */
  function want(on) {
    if (on === wanted) return;
    wanted = on;
    for (const host of Object.keys(peers)) {
      if (on) {
        const link = links.get(host);
        if (link) link.backoff = minBackoffMs;
        connect(host);
      } else close(host);
    }
  }

  return { want, isLive, stop: () => want(false) };
}
