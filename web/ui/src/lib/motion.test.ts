import { describe, expect, it } from 'vitest'

import { installMotionPause, shouldBeStill } from '@/lib/motion'

function fakes(hidden: boolean, focused: boolean) {
  const listeners: Record<string, () => void> = {}
  const attrs = new Set<string>()
  const on = (type: string, fn: () => void) => { listeners[type] = fn }
  const doc = {
    hidden,
    focused,
    hasFocus() { return this.focused },
    addEventListener: on,
    documentElement: { toggleAttribute: (n: string, force: boolean) => (force ? attrs.add(n) : attrs.delete(n), force) },
  }
  return { win: { addEventListener: on }, doc, attrs, fire: (t: string) => listeners[t]() }
}

describe('motion pause', () => {
  it('is still unless the page is visible and focused', () => {
    expect(shouldBeStill(false, true)).toBe(false)
    expect(shouldBeStill(false, false)).toBe(true)
    expect(shouldBeStill(true, true)).toBe(true)
  })

  it('marks the root still on blur and hide, and moving again on focus', () => {
    const f = fakes(false, true)
    installMotionPause(f.win, f.doc)
    expect(f.attrs.has('data-still')).toBe(false)
    f.doc.focused = false
    f.fire('blur')
    expect(f.attrs.has('data-still')).toBe(true)
    f.doc.focused = true
    f.fire('focus')
    expect(f.attrs.has('data-still')).toBe(false)
    f.doc.hidden = true
    f.fire('visibilitychange')
    expect(f.attrs.has('data-still')).toBe(true)
  })

  it('starts still when loaded in a background window', () => {
    const f = fakes(false, false)
    installMotionPause(f.win, f.doc)
    expect(f.attrs.has('data-still')).toBe(true)
  })
})
