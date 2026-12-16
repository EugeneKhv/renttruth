// Runs at most `limit` page loads at once; the rest wait in the order they were requested.
// Only what the visitor asked for is ever queued. Leaving the page cancels everything.

export type QueueState = { phase: "idle" } | { phase: "queued"; ahead: number } | { phase: "running" };

export type QueueJob = {
  key: string;
  run(signal: AbortSignal): Promise<void>;
  onState(state: QueueState): void;
};

export class LoadQueue {
  private readonly limit: number;
  private readonly active = new Map<string, { controller: AbortController; job: QueueJob }>();
  private waiting: QueueJob[] = [];
  private readonly shown = new Map<string, number>();

  constructor(limit = 2) {
    this.limit = limit;
  }

  /** False, and nothing happens, when this key is already waiting or running: no duplicate requests. */
  request(job: QueueJob): boolean {
    if (this.active.has(job.key) || this.waiting.some(item => item.key === job.key)) return false;
    this.waiting.push(job);
    this.pump();
    return true;
  }

  cancel(key: string) {
    const waiting = this.waiting.find(job => job.key === key);
    if (waiting) {
      this.waiting = this.waiting.filter(job => job !== waiting);
      this.shown.delete(key);
      waiting.onState({ phase: "idle" });
      this.announce();
      return;
    }
    this.active.get(key)?.controller.abort(); // its own finally releases the slot
  }

  cancelAll() {
    for (const job of this.waiting.splice(0)) job.onState({ phase: "idle" });
    this.shown.clear();
    for (const { controller } of this.active.values()) controller.abort();
  }

  private pump() {
    while (this.active.size < this.limit && this.waiting.length) {
      const job = this.waiting.shift()!;
      this.shown.delete(job.key);
      const controller = new AbortController();
      this.active.set(job.key, { controller, job });
      job.onState({ phase: "running" });
      void job.run(controller.signal).catch(() => {}).finally(() => {
        this.active.delete(job.key);
        job.onState({ phase: "idle" });
        this.pump();
      });
    }
    this.announce();
  }

  private announce() {
    this.waiting.forEach((job, index) => {
      const ahead = this.active.size + index;
      if (this.shown.get(job.key) === ahead) return; // unchanged: no needless re-render
      this.shown.set(job.key, ahead);
      job.onState({ phase: "queued", ahead });
    });
  }
}
