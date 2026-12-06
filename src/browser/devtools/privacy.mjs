import { DEVTOOLS_LIMITS } from './limits.mjs';

const L = DEVTOOLS_LIMITS;

export class PrivacyWindows {
  #windows = [];
  constructor(allowed) { this.allowed = allowed; }
  update() {
    const allowed = this.allowed();
    const now = Date.now();
    const open = this.#windows.at(-1);
    if (open && open.end === undefined) {
      // A clock step while private widens the window, never narrows it.
      open.start = Math.min(open.start, now);
      open.latest = Math.max(open.latest, now);
      if (allowed) open.end = open.latest;
    } else if (!allowed) {
      this.#windows.push({ start: now, latest: now });
      if (this.#windows.length > L.privateWindows) {
        const [first, second] = this.#windows.splice(0, 2);
        this.#windows.unshift({ start: Math.min(first.start, second.start), end: Math.max(first.end, second.end) });
      }
    }
    return allowed;
  }
  holds(time) {
    return time !== undefined && this.#windows.some(window => time >= window.start && time <= (window.end ?? Infinity));
  }
}
