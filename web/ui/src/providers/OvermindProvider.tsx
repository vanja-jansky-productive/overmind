import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'

import { api } from '@/api/client'
import { OvermindContext, loadSnapshot, stampOvermind, type OvermindState } from '@/hooks/useOvermind'
import { usePoller } from '@/hooks/usePoller'
import { getEventStream } from '@/lib/events'
import { createOvermindFeed } from '@/providers/overmindFeed'

export const OVERMIND_POLL_MS = 5000
const TOPICS = ['overmind'] as const

/**
 * Polls /api/overmind every 5s (paused while the page is hidden) for the whole app — or, while the
 * server's event stream is up (lib/events.ts), on its `overmind` change, its pings moving the clocks. A body that
 * only moved its clocks (`snapshotAt`, hosts' `fetchedAt`) changes no state: the clocks go to the
 * stamps in hooks/useOvermind.ts, so idle polls re-render nothing. The decisions live in
 * providers/overmindFeed.ts; this wires them to the poller and the context.
 */
export function OvermindProvider({ children, pollMs = OVERMIND_POLL_MS }: { children: ReactNode; pollMs?: number }) {
  const [feed] = useState(() => createOvermindFeed(loadSnapshot()))
  const state = useSyncExternalStore(feed.subscribe, feed.get, feed.get)

  const poll = useCallback((signal: AbortSignal) => feed.poll((s) => api.overmind({ signal: s }), signal), [feed])
  const pollNow = usePoller(poll, pollMs, { topics: TOPICS })
  // Pushed, no body arrives while nothing changes: the pings carry the server's clocks.
  useEffect(
    () =>
      getEventStream()?.onPing((p) => {
        if (!p.snapshotAt) return
        const hosts = Object.entries(p.fetchedAt ?? {}).map(([name, fetchedAt]) => ({ name, fetchedAt }))
        stampOvermind({ hosts } as unknown as Parameters<typeof stampOvermind>[0], p.snapshotAt, true)
      }),
    [],
  )
  // Only an explicit refresh shows "refreshing…"; background polls stay silent.
  const refresh = useCallback(() => {
    feed.startRefresh()
    pollNow()
  }, [feed, pollNow])

  const value = useMemo<OvermindState>(
    () => ({ ...state, refresh, applyOvermind: feed.apply, dropSession: feed.drop }),
    [state, refresh, feed],
  )
  return <OvermindContext.Provider value={value}>{children}</OvermindContext.Provider>
}
