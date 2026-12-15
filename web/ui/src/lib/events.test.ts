import { describe, expect, it } from 'vitest'

import { MAX_BACKOFF_MS, MIN_BACKOFF_MS, RESUME_STALE_MS, STALE_MS, chatTopic, createEventStream, topicHost } from './events'

type Fn = (e: { data?: string }) => void

function fakeSource() {
  const fns = new Map<string, Fn[]>()
  const s = {
    readyState: 1,
    closed: false,
    onerror: null as ((e: unknown) => void) | null,
    addEventListener: (type: string, fn: Fn) => void fns.set(type, [...(fns.get(type) ?? []), fn]),
    close: () => void (s.closed = true),
    emit: (type: string, data: unknown) => {
      for (const fn of fns.get(type) ?? []) fn({ data: JSON.stringify(data) })
    },
  }
  return s
}

function setup() {
  let t = 1000
  const sources: ReturnType<typeof fakeSource>[] = []
  const timers: { fn: () => void; ms: number; cleared: boolean }[] = []
  let watchdog: (() => void) | null = null
  const winFns = new Map<string, () => void>()
  const docFns = new Map<string, () => void>()
  const doc = { visibilityState: 'visible', addEventListener: (type: string, fn: () => void) => void docFns.set(type, fn) }
  const stream = createEventStream({
    open: () => {
      const s = fakeSource()
      sources.push(s)
      return s
    },
    now: () => t,
    setTimer: (fn, ms) => {
      const x = { fn, ms, cleared: false }
      timers.push(x)
      return x
    },
    clearTimer: (x) => {
      if (x) (x as { cleared: boolean }).cleared = true
    },
    setRepeat: (fn) => (watchdog = fn),
    clearRepeat: () => (watchdog = null),
    win: { addEventListener: (type, fn) => void winFns.set(type, fn) },
    doc,
  })
  return {
    stream,
    sources,
    last: () => sources[sources.length - 1],
    timers: () => timers.filter((x) => !x.cleared),
    advance: (ms: number) => (t += ms),
    watchdog: () => watchdog?.(),
    win: winFns,
    doc,
    docFns,
  }
}

describe('event stream', () => {
  it('covers `overmind` once connected, a chat topic only for a live host; dispatches changes by topic', () => {
    const fx = setup()
    const status: boolean[] = []
    fx.stream.onStatus(() => status.push(fx.stream.connected()))
    expect(fx.stream.covers(['overmind'])).toBe(false)
    fx.last().emit('hello', { self: 'laptop', live: ['laptop'], at: 1 })
    expect(status).toEqual([true])
    expect(fx.stream.covers(['overmind', chatTopic('laptop', 's1')])).toBe(true)
    expect(fx.stream.covers([chatTopic('workstation', 's2')])).toBe(false)
    fx.last().emit('live', { live: ['laptop', 'workstation'] })
    expect(fx.stream.covers([chatTopic('workstation', 's2')])).toBe(true)
    expect(status).toEqual([true, true])

    const got: string[] = []
    const off = fx.stream.subscribe('chat:laptop/s1', () => got.push('s1'))
    fx.stream.subscribe('overmind', () => got.push('om'))
    fx.last().emit('change', { topic: 'chat:laptop/s1' })
    fx.last().emit('change', { topic: 'overmind' })
    fx.last().emit('change', { topic: 'chat:laptop/other' })
    off()
    fx.last().emit('change', { topic: 'chat:laptop/s1' })
    expect(got).toEqual(['s1', 'om'])

    const pings: number[] = []
    fx.stream.onPing((p) => pings.push(p.at))
    fx.last().emit('ping', { at: 77 })
    expect(pings).toEqual([77])
  })

  it('an error closes the source, falls back (not connected), and reconnects with a doubling backoff', () => {
    const fx = setup()
    fx.last().emit('hello', { live: [] })
    fx.last().onerror?.({})
    expect(fx.sources[0].closed).toBe(true)
    expect(fx.stream.connected()).toBe(false)
    expect(fx.timers().map((x) => x.ms)).toEqual([MIN_BACKOFF_MS])
    fx.timers()[0].fn()
    expect(fx.sources).toHaveLength(2)
    fx.last().onerror?.({})
    expect(fx.timers().at(-1)?.ms).toBe(MIN_BACKOFF_MS * 2)
    for (let i = 0; i < 10; i++) {
      fx.timers().at(-1)?.fn()
      fx.last().onerror?.({})
    }
    expect(fx.timers().at(-1)?.ms).toBe(MAX_BACKOFF_MS)
    // A hello resets it.
    fx.timers().at(-1)?.fn()
    fx.last().emit('hello', { live: [] })
    fx.last().onerror?.({})
    expect(fx.timers().at(-1)?.ms).toBe(MIN_BACKOFF_MS)
  })

  it('a silent stream (no ping for STALE_MS) is replaced; coming back replaces one quiet for RESUME_STALE_MS', () => {
    const fx = setup()
    fx.last().emit('hello', { live: [] })
    fx.advance(STALE_MS - 1)
    fx.watchdog()
    expect(fx.sources).toHaveLength(1)
    fx.advance(2)
    fx.watchdog()
    expect(fx.sources).toHaveLength(2)
    expect(fx.sources[0].closed).toBe(true)
    // An old source's late events are ignored.
    const got: string[] = []
    fx.stream.subscribe('overmind', () => got.push('x'))
    fx.sources[0].emit('change', { topic: 'overmind' })
    expect(got).toEqual([])

    fx.last().emit('hello', { live: [] })
    fx.advance(RESUME_STALE_MS - 1)
    fx.win.get('pageshow')?.()
    expect(fx.sources).toHaveLength(2)
    fx.advance(2)
    fx.doc.visibilityState = 'hidden'
    fx.docFns.get('visibilitychange')?.()
    expect(fx.sources).toHaveLength(2)
    fx.doc.visibilityState = 'visible'
    fx.docFns.get('visibilitychange')?.()
    expect(fx.sources).toHaveLength(3)
    fx.win.get('online')?.()
    expect(fx.sources).toHaveLength(3) // just opened
  })

  it('topicHost', () => {
    expect(topicHost('overmind')).toBe(null)
    expect(topicHost('chat:laptop/s1')).toBe('laptop')
    expect(topicHost('chat:/x')).toBe(null)
  })
})
