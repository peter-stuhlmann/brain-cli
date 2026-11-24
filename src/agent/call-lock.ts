/** How many sub-agents one assistant may have at work at the same time; further tasks wait their turn. */
export const MAX_PARALLEL_TASKS = 8;

/** How long a tool waits at most for the text before its call to be printed. */
const GATE_TIMEOUT_MS = 500;

/**
 * Decides which tool calls of one answer run at the same time. Tasks for sub-agents
 * run side by side; every other call has the stage to itself, so that what it prints
 * and asks never mixes with another call. Calls start in the order they were made.
 */
export class CallLock {
  private sharing = 0;
  private alone = false;
  private waiting: Array<{ shared: boolean; start: () => void }> = [];

  constructor(private maxShared = MAX_PARALLEL_TASKS) {}

  /** Waits for its turn. The returned function gives the turn back. */
  acquire(shared: boolean): Promise<() => void> {
    return new Promise((resolve) => {
      let released = false;
      this.waiting.push({
        shared,
        start: () =>
          resolve(() => {
            if (released) return;
            released = true;
            if (shared) this.sharing--;
            else this.alone = false;
            this.next();
          }),
      });
      this.next();
    });
  }

  private next(): void {
    for (let first = this.waiting[0]; first && !this.alone; first = this.waiting[0]) {
      if (first.shared) {
        if (this.sharing >= this.maxShared) return;
        this.sharing++;
      } else {
        if (this.sharing > 0) return;
        this.alone = true;
      }
      this.waiting.shift();
      first.start();
    }
  }
}

/** Lets a tool wait until the text before its call has been printed. */
export class ToolCallGate {
  private seen = new Set<string>();
  private waiting = new Map<string, () => void>();
  /** Calls whose headline has been printed in the current turn. */
  readonly announced = new Set<string>();

  /** The text before the call `id` is on screen. */
  mark(id: string): void {
    this.seen.add(id);
    this.waiting.get(id)?.();
    this.waiting.delete(id);
  }

  /** Resolves once the call `id` is marked, or after a short while: display order never blocks a tool. */
  wait(id: string): Promise<void> {
    if (this.seen.has(id)) return Promise.resolve();
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      setTimeout(resolve, GATE_TIMEOUT_MS);
    });
  }
}
