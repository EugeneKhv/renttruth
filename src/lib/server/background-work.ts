/**
 * Bounds how many pieces of work run at once. A delivery that outlives its HTTP response keeps its slot until it
 * ends, so a slow mail server cannot make the process pile up connections: the caller gets `null` and answers "busy".
 */
export function createWorkLimiter(maxConcurrent: number) {
  let running = 0;
  return {
    get running() { return running; },
    tryRun<T>(task: () => Promise<T>): Promise<T> | null {
      if (running >= maxConcurrent) return null;
      running += 1;
      let promise: Promise<T>;
      try { promise = task(); } catch (error) { running -= 1; return Promise.reject(error); }
      return promise.finally(() => { running -= 1; });
    },
  };
}
