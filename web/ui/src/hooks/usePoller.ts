import { useCallback, useEffect, useRef } from 'react'

import { isAbortError } from '@/api/client'
import { PUSH_SAFETY_MS, getEventStream } from '@/lib/events'

export interface PollerOptions {
  /** false stops polling (and aborts the in-flight request). Default true. */
  enabled?: boolean
  /**
   * The server's change topics this poll reads (lib/events.ts). While the event stream covers
   * them, a change polls at once and the interval stretches to PUSH_SAFETY_MS; the stream coming
   * back polls once (what changed while it was down). Without a stream, plain polling.
   */
  topics?: readonly string[]
}

/**
 * setTimeout-chained poller:
 * - never overlaps (the next tick is scheduled after the previous one settles);
 * - the first run always happens, even in a hidden/prerendered tab, so a view never
 *   sits on skeletons; after that a hidden document pauses polling;
 * - becoming visible again (visibilitychange / pageshow) polls immediately;
 * - unmount / disable aborts the in-flight request via the AbortSignal passed to `fn`.
 *
 * - with `topics`, pushed: see PollerOptions.topics. A change while a run is in flight runs once
 *   more right after it, so a busy stream never aborts every run.
 *
 * `fn` may change between renders; the latest one is always called.
 * Returns `refresh()`: abort any in-flight run and poll now (even while hidden).
 */
export function usePoller(fn: (signal: AbortSignal) => Promise<void>, intervalMs: number, { enabled = true, topics }: PollerOptions = {}) {
  const topicsKey = topics?.join('\n') ?? ''
  const fnRef = useRef(fn)
  useEffect(() => {
    fnRef.current = fn
  }, [fn])

  const refreshRef = useRef<() => void>(() => {})

  useEffect(() => {
    if (!enabled) return
    let timer: ReturnType<typeof setTimeout> | undefined
    let controller: AbortController | null = null
    let stopped = false
    let running = false
    let firstRun = true
    let forced = false
    let again = false

    const watched = topicsKey ? topicsKey.split('\n') : []
    const stream = watched.length ? getEventStream() : null
    let pushed = stream?.covers(watched) ?? false
    const every = () => (pushed ? Math.max(intervalMs, PUSH_SAFETY_MS) : intervalMs)

    const schedule = (ms = every()) => {
      if (stopped) return
      clearTimeout(timer)
      timer = setTimeout(tick, ms)
    }

    async function tick() {
      if (stopped || running) return
      clearTimeout(timer)
      if (!firstRun && !forced && document.visibilityState !== 'visible') {
        schedule()
        return
      }
      firstRun = false
      forced = false
      running = true
      const mine = new AbortController()
      controller = mine
      try {
        await fnRef.current(mine.signal)
      } catch (err) {
        if (!isAbortError(err)) console.warn('poll failed', err)
      } finally {
        // A refresh() may have replaced this run; only the current run reschedules.
        if (controller === mine) {
          running = false
          schedule(again ? 0 : every())
          again = false
        }
      }
    }

    const refresh = () => {
      if (stopped) return
      if (running && controller) controller.abort()
      controller = null
      running = false
      forced = true // an explicit refresh runs even in a hidden tab
      schedule(0)
    }
    refreshRef.current = refresh

    const onVisible = () => {
      if (document.visibilityState === 'visible') refresh()
    }

    // A pushed change: poll now, or once more after the run in flight. A hidden page polls when
    // it comes back (onVisible), not now.
    const nudge = () => {
      if (stopped || document.visibilityState !== 'visible') return
      if (running) again = true
      else schedule(0)
    }
    const offs = stream
      ? [
          ...watched.map((t) => stream.subscribe(t, nudge)),
          stream.onStatus(() => {
            const was = pushed
            pushed = stream.covers(watched)
            if (pushed && !was) nudge() // back: catch up on what changed meanwhile
            else if (!pushed && was && !running) schedule() // down: the normal interval again
          }),
        ]
      : []
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('pageshow', onVisible)
    tick()

    return () => {
      stopped = true
      clearTimeout(timer)
      controller?.abort()
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('pageshow', onVisible)
      for (const off of offs) off()
      refreshRef.current = () => {}
    }
  }, [enabled, intervalMs, topicsKey])

  return useCallback(() => refreshRef.current(), [])
}
