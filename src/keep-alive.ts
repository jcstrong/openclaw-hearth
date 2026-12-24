export const DEFAULT_KEEP_ALIVE_TTL_MS = 5 * 60 * 1000;

export interface WarmSessionCacheOptions<T> {
  ttlMs?: number;
  onEvict: (value: T) => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (id: unknown) => void;
}

/**
 * Holds a live view/session across short navigation away from the plugin page.
 * Once `park()` is called, the cached entry remains claimable until `ttlMs` elapses,
 * after which it is evicted via `onEvict`.
 */
export class WarmSessionCache<T> {
  private readonly ttlMs: number;
  private readonly onEvict: (value: T) => void;
  private readonly now: () => number;
  private readonly setTimerFn: (fn: () => void, ms: number) => unknown;
  private readonly clearTimerFn: (id: unknown) => void;

  private value: T | null = null;
  private detachedAt: number | null = null;
  private timerId: unknown = null;

  constructor(options: WarmSessionCacheOptions<T>) {
    this.ttlMs = options.ttlMs ?? DEFAULT_KEEP_ALIVE_TTL_MS;
    this.onEvict = options.onEvict;
    this.now = options.now ?? (() => Date.now());
    this.setTimerFn = options.setTimer ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
    this.clearTimerFn =
      options.clearTimer ??
      ((id) => globalThis.clearTimeout(id as ReturnType<typeof globalThis.setTimeout>));
  }

  private cancelTimer(): void {
    if (this.timerId !== null) {
      this.clearTimerFn(this.timerId);
      this.timerId = null;
    }
  }

  set(value: T): void {
    this.cancelTimer();
    if (this.value !== null && this.value !== value) {
      const previous = this.value;
      this.value = null;
      this.detachedAt = null;
      this.onEvict(previous);
    }
    this.value = value;
    this.detachedAt = null;
  }

  getActive(): T | null {
    if (this.value === null) {
      return null;
    }
    if (this.detachedAt !== null && this.now() - this.detachedAt >= this.ttlMs) {
      this.clear();
      return null;
    }
    return this.value;
  }

  claim(): T | null {
    const active = this.getActive();
    if (active === null) {
      return null;
    }
    this.cancelTimer();
    this.detachedAt = null;
    return active;
  }

  park(): void {
    if (this.value === null || this.detachedAt !== null) {
      return;
    }
    this.detachedAt = this.now();
    this.cancelTimer();
    this.timerId = this.setTimerFn(() => {
      this.timerId = null;
      this.clear();
    }, this.ttlMs);
  }

  clear(): void {
    this.cancelTimer();
    if (this.value === null) {
      this.detachedAt = null;
      return;
    }
    const previous = this.value;
    this.value = null;
    this.detachedAt = null;
    this.onEvict(previous);
  }
}
