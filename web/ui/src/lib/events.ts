/**
 * The server's change events (#40): one EventSource on /api/events for the whole app. It carries
 * invalidations, not data — `change { topic }` says what to refetch (web/lib/events.mjs):
 *   overmind            the session list
 *   chat:<host>/<id>    one session's chat (transcript, prompt queue, its row)
 *
 * A poller given topics (hooks/usePoller.ts) refetches on their change and otherwise only every
 * PUSH_SAFETY_MS — while the stream `covers` them. It does not while the stream is down, or for a
 * host whose chat changes the server cannot see (`live`: its watcher is degraded, a peer's stream
 * is not relayed): then it polls as before.
 *
 * Dead streams: iOS/PWA streams die silently in the background with `readyState` still OPEN, so
 * a stream with no message for STALE_MS (pings come every 25 s) is replaced, and coming back
 * (visibilitychange / pageshow / online) replaces one that has been quiet for RESUME_STALE_MS.
 * Errors back off from MIN_BACKOFF_MS to MAX_BACKOFF_MS; pollers fall back meanwhile.
 */

export const PUSH_SAFETY_MS = 5 * 60_000
export const STALE_MS = 60_000
export const RESUME_STALE_MS = 35_000
export const MIN_BACKOFF_MS = 1000
export const MAX_BACKOFF_MS = 30_000
const WATCHDOG_MS = 15_000

export interface PingData {
  at: number
  snapshotAt?: number
  fetchedAt?: Record<string, number | null>
}

export interface EventStream {
  /** `fn` on each change of `topic`. */
  subscribe: (topic: string, fn: () => void) => () => void
  /** `fn` when `connected` or `live` changed. */
  onStatus: (fn: () => void) => () => void
  /** `fn` on each heartbeat. */
  onPing: (fn: (p: PingData) => void) => () => void
  /** True while every topic's changes reach this stream. */
  covers: (topics: readonly string[]) => boolean
  connected: () => boolean
  stop: () => void
}

interface SourceLike {
  readyState: number
  addEventListener: (type: string, fn: (e: { data?: string }) => void) => void
  close: () => void
  onerror: ((e: unknown) => void) | null
}

export interface EventStreamDeps {
  url?: string
  open: (url: string) => SourceLike
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (t: unknown) => void
  setRepeat?: (fn: () => void, ms: number) => unknown
  clearRepeat?: (t: unknown) => void
  /** Window-ish: `focus`-free resume signals. */
  win?: { addEventListener: (type: string, fn: () => void) => void } | null
  doc?: { addEventListener: (type: string, fn: () => void) => void; visibilityState: string } | null
}

/** The host a topic needs `live` for; null when being connected is enough. */
export function topicHost(topic: string): string | null {
  if (!topic.startsWith('chat:')) return null
  const rest = topic.slice(5)
  const slash = rest.indexOf('/')
  return slash > 0 ? rest.slice(0, slash) : null
}

export function createEventStream({
  url = '/api/events',
  open,
  now = Date.now,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
  setRepeat = (fn, ms) => setInterval(fn, ms),
  clearRepeat = (t) => clearInterval(t as ReturnType<typeof setInterval>),
  win = null,
  doc = null,
}: EventStreamDeps): EventStream {
  const topics = new Map<string, Set<() => void>>()
  const statusFns = new Set<() => void>()
  const pingFns = new Set<(p: PingData) => void>()
  let source: SourceLike | null = null
  let connected = false
  let live = new Set<string>()
  let lastMessage = 0
  let backoff = MIN_BACKOFF_MS
  let retry: unknown = null
  let stopped = false

  const notify = () => {
    for (const fn of [...statusFns]) fn()
  }
  const setState = (c: boolean, l: Set<string> = live) => {
    const same = c === connected && l.size === live.size && [...l].every((h) => live.has(h))
    connected = c
    live = l
    if (!same) notify()
  }
  const parse = (e: { data?: string }): unknown => {
    try {
      return JSON.parse(e.data ?? 'null')
    } catch {
      return null
    }
  }

  function close() {
    if (!source) return
    source.onerror = null
    source.close()
    source = null
  }

  function connect() {
    if (stopped) return
    clearTimer(retry)
    retry = null
    close()
    const s = open(url)
    source = s
    lastMessage = now()
    const mine = (fn: (e: { data?: string }) => void) => (e: { data?: string }) => {
      if (source !== s) return
      lastMessage = now()
      fn(e)
    }
    s.addEventListener(
      'hello',
      mine((e) => {
        backoff = MIN_BACKOFF_MS
        const d = parse(e) as { live?: unknown } | null
        setState(true, new Set(Array.isArray(d?.live) ? (d.live as string[]) : []))
      }),
    )
    s.addEventListener(
      'live',
      mine((e) => {
        const d = parse(e) as { live?: unknown } | null
        if (Array.isArray(d?.live)) setState(connected, new Set(d.live as string[]))
      }),
    )
    s.addEventListener(
      'ping',
      mine((e) => {
        const d = parse(e) as PingData | null
        if (d) for (const fn of [...pingFns]) fn(d)
      }),
    )
    s.addEventListener(
      'change',
      mine((e) => {
        const topic = (parse(e) as { topic?: unknown } | null)?.topic
        if (typeof topic !== 'string') return
        for (const fn of [...(topics.get(topic) ?? [])]) fn()
      }),
    )
    // EventSource retries by itself, but silently and on its own schedule: close it, fall back to
    // polling, and come back after our backoff.
    s.onerror = () => {
      if (source !== s) return
      close()
      setState(false)
      retry = setTimer(connect, backoff)
      backoff = Math.min(MAX_BACKOFF_MS, backoff * 2)
    }
  }

  const reconnectNow = () => {
    backoff = MIN_BACKOFF_MS
    setState(false)
    connect()
  }

  const watchdog = setRepeat(() => {
    if (source && now() - lastMessage > STALE_MS) reconnectNow()
  }, WATCHDOG_MS)

  const resume = () => {
    if (doc && doc.visibilityState !== 'visible') return
    if (!source || now() - lastMessage > RESUME_STALE_MS) reconnectNow()
  }
  doc?.addEventListener('visibilitychange', resume)
  win?.addEventListener('pageshow', resume)
  win?.addEventListener('online', resume)

  connect()

  return {
    subscribe: (topic, fn) => {
      let set = topics.get(topic)
      if (!set) topics.set(topic, (set = new Set()))
      set.add(fn)
      return () => {
        set.delete(fn)
        if (!set.size) topics.delete(topic)
      }
    },
    onStatus: (fn) => {
      statusFns.add(fn)
      return () => void statusFns.delete(fn)
    },
    onPing: (fn) => {
      pingFns.add(fn)
      return () => void pingFns.delete(fn)
    },
    covers: (ts) =>
      connected &&
      ts.every((t) => {
        const h = topicHost(t)
        return h === null || live.has(h)
      }),
    connected: () => connected,
    stop: () => {
      stopped = true
      clearTimer(retry)
      clearRepeat(watchdog)
      close()
      setState(false)
    },
  }
}

let shared: EventStream | null | undefined

/** The app's stream, opened on first use; null where there is no EventSource (tests, old browsers). */
export function getEventStream(): EventStream | null {
  if (shared !== undefined) return shared
  if (typeof EventSource === 'undefined' || typeof window === 'undefined') return (shared = null)
  shared = createEventStream({
    open: (u) => new EventSource(u) as unknown as SourceLike,
    win: window,
    doc: document,
  })
  return shared
}

/** The topic for one session's chat (web/lib/events.mjs#chatTopic). */
export const chatTopic = (host: string, id: string) => `chat:${host}/${id}`
