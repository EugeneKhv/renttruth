import assert from "node:assert/strict";
import test from "node:test";
import { LoadQueue } from "../src/lib/load-queue.ts";

function job(key, log, hold) {
  const states = [];
  return {
    key, states,
    run: async signal => {
      log.push(`start ${key}`);
      await new Promise((resolve, reject) => {
        hold[key] = resolve;
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
      log.push(`end ${key}`);
    },
    onState: state => states.push(state.phase === "queued" ? `queued:${state.ahead}` : state.phase),
  };
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test("at most two loads run at once and the rest wait in order with a position", async () => {
  const log = [];
  const hold = {};
  const queue = new LoadQueue(2);
  const jobs = ["a", "b", "c", "d", "e", "f"].map(key => job(key, log, hold));
  for (const item of jobs) assert.equal(queue.request(item), true);
  await tick();
  assert.deepEqual(log, ["start a", "start b"]);
  assert.deepEqual(jobs[2].states, ["queued:2"]);
  assert.deepEqual(jobs[5].states, ["queued:5"]);
  hold.a();
  await tick();
  assert.deepEqual(log.slice(-2), ["end a", "start c"]);
  assert.deepEqual(jobs[5].states.at(-1), "queued:4", "positions move forward");
  for (const key of ["b", "c", "d", "e", "f"]) { await tick(); hold[key]?.(); }
  await tick(); await tick(); await tick();
  const running = log.reduce((state, line) => {
    state.now += line.startsWith("start") ? 1 : -1;
    state.max = Math.max(state.max, state.now);
    return state;
  }, { now: 0, max: 0 });
  assert.equal(running.max, 2);
  assert.deepEqual(log.filter(line => line.startsWith("start")), ["a", "b", "c", "d", "e", "f"].map(key => `start ${key}`));
});

test("a section already waiting or running cannot be requested again", async () => {
  const log = [];
  const hold = {};
  const queue = new LoadQueue(1);
  assert.equal(queue.request(job("a", log, hold)), true);
  assert.equal(queue.request(job("b", log, hold)), true);
  assert.equal(queue.request(job("a", log, hold)), false, "running");
  assert.equal(queue.request(job("b", log, hold)), false, "waiting");
  await tick();
  assert.deepEqual(log, ["start a"], "no duplicate request");
  hold.a(); await tick(); hold.b(); await tick();
  assert.equal(queue.request(job("a", log, hold)), true, "it can be opened again once finished");
});

test("cancelling removes a waiting section and aborts a running one", async () => {
  const log = [];
  const hold = {};
  const queue = new LoadQueue(1);
  const a = job("a", log, hold);
  const b = job("b", log, hold);
  queue.request(a); queue.request(b);
  queue.cancel("b");
  assert.deepEqual(b.states.at(-1), "idle");
  queue.cancel("a");
  await tick(); await tick();
  assert.deepEqual(log, ["start a"], "b never started");
  assert.equal(a.states.at(-1), "idle");
});

test("leaving the page cancels everything, waiting and running", async () => {
  const log = [];
  const hold = {};
  const queue = new LoadQueue(2);
  const jobs = ["a", "b", "c", "d"].map(key => job(key, log, hold));
  jobs.forEach(item => queue.request(item));
  await tick();
  queue.cancelAll();
  await tick(); await tick();
  assert.deepEqual(log, ["start a", "start b"], "queued sections never started");
  assert.ok(jobs.every(item => item.states.at(-1) === "idle"));
});
