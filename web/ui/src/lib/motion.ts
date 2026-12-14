/**
 * Looping animations (the typing dots, pulsing dots, spinners) keep the browser restyling every
 * frame while nothing changes: on an idle open session they were ~27% of WebKit's CPU
 * (docs/perf-research.md, Idle animations). `html[data-still]` pauses them (index.css) whenever the
 * window is hidden or not focused: Overmind mostly sits visible but in the background. Focus
 * resumes them. Call once at startup.
 */
export interface MotionHost {
  addEventListener: (type: string, fn: () => void) => void
}
export interface MotionDoc extends MotionHost {
  hidden: boolean
  hasFocus: () => boolean
  documentElement: { toggleAttribute: (name: string, force: boolean) => boolean }
}

/** Still while the page is hidden or the window has no focus. */
export const shouldBeStill = (hidden: boolean, focused: boolean): boolean => hidden || !focused

export function installMotionPause(win: MotionHost = window, doc: MotionDoc = document): void {
  const sync = () => {
    doc.documentElement.toggleAttribute('data-still', shouldBeStill(doc.hidden, doc.hasFocus()))
  }
  win.addEventListener('focus', sync)
  win.addEventListener('blur', sync)
  doc.addEventListener('visibilitychange', sync)
  sync()
}
