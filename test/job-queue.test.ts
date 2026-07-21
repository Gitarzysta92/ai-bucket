import assert from "node:assert/strict";
import test from "node:test";
import { GenerationQueue, type TextGenerator } from "../src/job-queue.js";

interface PendingGeneration {
  prompt: string;
  aborted: boolean;
  resolve: (text: string) => void;
}

class ControlledGenerator implements TextGenerator {
  readonly isReady = true;
  readonly pending: PendingGeneration[] = [];

  async generateText(prompt: string, options?: { signal?: AbortSignal }): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const pending: PendingGeneration = { prompt, aborted: false, resolve };
      this.pending.push(pending);
      const onAbort = () => {
        pending.aborted = true;
        reject(new Error("aborted"));
      };
      if (options?.signal?.aborted) {
        onAbort();
      } else {
        options?.signal?.addEventListener("abort", onAbort, { once: true });
      }
    });
  }
}

class AuthenticatingGenerator implements TextGenerator {
  isReady = false;

  async generateText(prompt: string): Promise<string> {
    return `ready:${prompt}`;
  }
}

const quietLogger = { info() {}, error() {} };

test("dispatches one global FIFO queue across an arbitrary worker pool", async () => {
  const workerA = new ControlledGenerator();
  const workerB = new ControlledGenerator();
  const workerC = new ControlledGenerator();
  const queue = new GenerationQueue({
    generators: { a: workerA, b: workerB, c: workerC },
    maxConcurrencyPerWorker: 1,
    maxQueue: 1,
    jobTtlMs: 60_000,
    maxRetainedJobs: 10,
    logger: quietLogger,
  });

  const first = queue.enqueue("first");
  const second = queue.enqueue("second");
  const third = queue.enqueue("third");
  const fourth = queue.enqueue("fourth");
  assert.throws(() => queue.enqueue("fifth"), /Generation queue is full/);

  await flushTasks();
  assert.equal(queue.get(first.id)?.account, "a");
  assert.equal(queue.get(second.id)?.account, "b");
  assert.equal(queue.get(third.id)?.account, "c");
  assert.equal(queue.get(fourth.id)?.status, "queued");
  assert.deepEqual(
    queue.stats().workers,
    {
      a: { ready: true, active: 1, capacity: 1 },
      b: { ready: true, active: 1, capacity: 1 },
      c: { ready: true, active: 1, capacity: 1 },
    },
  );

  workerB.pending[0]?.resolve("second-result");
  await flushTasks();
  assert.equal(queue.get(fourth.id)?.status, "running");
  assert.equal(queue.get(fourth.id)?.account, "b");
  assert.equal(workerB.pending[1]?.prompt, "fourth");

  workerA.pending[0]?.resolve("first-result");
  workerC.pending[0]?.resolve("third-result");
  workerB.pending[1]?.resolve("fourth-result");
  assert.equal(await queue.waitForIdle(1_000), true);
  assert.equal(queue.stats().totals.accepted, 4);
  assert.equal(queue.stats().totals.completed, 4);
  assert.match(queue.prometheusMetrics(), /codex_gateway_worker_ready\{worker="c"\} 1/);
});

test("cancels queued and running jobs and stops accepting during shutdown", async () => {
  const worker = new ControlledGenerator();
  const logs: string[] = [];
  const queue = new GenerationQueue({
    generators: { worker: worker },
    maxConcurrencyPerWorker: 1,
    maxQueue: 1,
    jobTtlMs: 60_000,
    maxRetainedJobs: 10,
    logger: { info: (message) => logs.push(String(message)), error() {} },
  });

  const running = queue.enqueue("running");
  const queued = queue.enqueue("queued");
  await flushTasks();

  assert.equal(queue.cancel(queued.id)?.status, "cancelled");
  assert.equal(queue.cancel(running.id)?.status, "cancelled");
  await flushTasks();
  assert.equal(worker.pending[0]?.aborted, true);
  assert.equal(queue.isIdle, true);
  assert.equal(queue.stats().totals.cancelled, 2);
  assert.equal(logs.length, 2);

  queue.beginShutdown();
  assert.equal(queue.isAccepting, false);
  assert.throws(() => queue.enqueue("rejected"), /Gateway is shutting down/);
  assert.match(
    queue.prometheusMetrics(),
    /codex_gateway_jobs_finished_total\{status="cancelled"\} 2/,
  );
});

test("starts queued work when authentication makes a worker ready", async () => {
  const worker = new AuthenticatingGenerator();
  const queue = new GenerationQueue({
    generators: { worker },
    maxConcurrencyPerWorker: 1,
    maxQueue: 10,
    jobTtlMs: 60_000,
    maxRetainedJobs: 10,
    logger: quietLogger,
  });

  const job = queue.enqueue("after-login");
  await flushTasks();
  assert.equal(queue.get(job.id)?.status, "queued");

  worker.isReady = true;
  queue.workersChanged();
  assert.equal(await queue.waitForIdle(1_000), true);
  assert.equal(queue.get(job.id)?.status, "completed");
  assert.equal(queue.get(job.id)?.text, "ready:after-login");
});

async function flushTasks(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}
