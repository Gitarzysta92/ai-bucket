import { randomUUID } from "node:crypto";
import { GatewayError, QueueFullError } from "./errors.js";

export type JobStatus = "queued" | "running" | "completed" | "failed" | "cancelled";
type TerminalStatus = "completed" | "failed" | "cancelled";

export interface JobError {
  code: string;
  message: string;
}

export interface JobView {
  id: string;
  account?: string;
  status: JobStatus;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  text?: string;
  error?: JobError;
}

export interface TextGenerator {
  readonly isReady: boolean;
  generateText(prompt: string, options?: { signal?: AbortSignal }): Promise<string>;
}

export interface GenerationQueueOptions {
  generators: Record<string, TextGenerator>;
  maxConcurrencyPerWorker: number;
  maxQueue: number;
  jobTtlMs: number;
  maxRetainedJobs: number;
  logger?: Pick<Console, "info" | "error">;
  now?: () => number;
}

export interface QueueStats {
  accepting: boolean;
  maxQueue: number;
  maxConcurrencyPerWorker: number;
  queued: number;
  running: number;
  retained: number;
  oldestQueuedAt?: string;
  byStatus: Record<JobStatus, number>;
  totals: {
    accepted: number;
    completed: number;
    failed: number;
    cancelled: number;
  };
  workers: Record<string, { ready: boolean; active: number; capacity: number }>;
}

interface StoredJob extends JobView {
  prompt?: string;
  controller?: AbortController;
  createdAtMs: number;
  startedAtMs?: number;
  completedAtMs?: number;
}

export class GenerationQueue {
  private readonly jobs = new Map<string, StoredJob>();
  private readonly pending: string[] = [];
  private readonly active: Record<string, number>;
  private readonly workerIds: string[];
  private readonly logger: Pick<Console, "info" | "error">;
  private readonly now: () => number;
  private readonly idleWaiters = new Set<() => void>();
  private readonly totals = { accepted: 0, completed: 0, failed: 0, cancelled: 0 };
  private readonly durations = {
    completed: { count: 0, sumMs: 0 },
    failed: { count: 0, sumMs: 0 },
    cancelled: { count: 0, sumMs: 0 },
  };
  private drainScheduled = false;
  private nextWorkerIndex = 0;
  private accepting = true;

  constructor(private readonly options: GenerationQueueOptions) {
    this.workerIds = Object.keys(options.generators).sort();
    if (this.workerIds.length === 0) {
      throw new Error("GenerationQueue requires at least one worker");
    }
    this.active = Object.fromEntries(this.workerIds.map((id) => [id, 0]));
    this.logger = options.logger ?? console;
    this.now = options.now ?? Date.now;
  }

  get isAccepting(): boolean {
    return this.accepting;
  }

  get isIdle(): boolean {
    return this.pending.length === 0 && this.runningCount() === 0;
  }

  enqueue(prompt: string): JobView {
    if (!this.accepting) {
      throw new GatewayError("Gateway is shutting down", 503, "shutting_down");
    }
    this.cleanup();
    this.ensureStoreCapacity();
    this.ensureQueueCapacity();

    const createdAtMs = this.now();
    const job: StoredJob = {
      id: randomUUID(),
      status: "queued",
      createdAt: new Date(createdAtMs).toISOString(),
      createdAtMs,
      prompt,
    };
    this.jobs.set(job.id, job);
    this.pending.push(job.id);
    this.totals.accepted += 1;
    this.scheduleDrain();
    return toView(job);
  }

  get(id: string): JobView | undefined {
    this.cleanup();
    const job = this.jobs.get(id);
    return job ? toView(job) : undefined;
  }

  cancel(id: string): JobView | undefined {
    this.cleanup();
    const job = this.jobs.get(id);
    if (!job) {
      return undefined;
    }
    if (isTerminal(job.status)) {
      return toView(job);
    }

    if (job.status === "queued") {
      const index = this.pending.indexOf(id);
      if (index >= 0) {
        this.pending.splice(index, 1);
      }
    }
    job.controller?.abort();
    this.finalize(job, "cancelled");
    this.scheduleDrain();
    this.notifyIdle();
    return toView(job);
  }

  cancelAll(): void {
    for (const job of this.jobs.values()) {
      if (!isTerminal(job.status)) {
        this.cancel(job.id);
      }
    }
  }

  beginShutdown(): void {
    this.accepting = false;
  }

  workersChanged(): void {
    this.scheduleDrain();
  }

  async waitForIdle(timeoutMs: number): Promise<boolean> {
    if (this.isIdle) {
      return true;
    }
    if (timeoutMs === 0) {
      return false;
    }

    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (idle: boolean) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        this.idleWaiters.delete(onIdle);
        resolve(idle);
      };
      const onIdle = () => finish(true);
      const timer = setTimeout(() => finish(false), timeoutMs);
      timer.unref();
      this.idleWaiters.add(onIdle);
    });
  }

  stats(): QueueStats {
    this.cleanup();
    const byStatus: Record<JobStatus, number> = {
      queued: 0,
      running: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
    };
    for (const job of this.jobs.values()) {
      byStatus[job.status] += 1;
    }

    const oldestQueued = this.pending
      .map((id) => this.jobs.get(id))
      .find((job): job is StoredJob => job !== undefined && job.status === "queued");
    const workers = Object.fromEntries(
      this.workerIds.map((id) => [
        id,
        {
          ready: this.options.generators[id]?.isReady ?? false,
          active: this.active[id] ?? 0,
          capacity: this.options.maxConcurrencyPerWorker,
        },
      ]),
    );

    return {
      accepting: this.accepting,
      maxQueue: this.options.maxQueue,
      maxConcurrencyPerWorker: this.options.maxConcurrencyPerWorker,
      queued: this.pending.length,
      running: this.runningCount(),
      retained: this.jobs.size,
      ...(oldestQueued ? { oldestQueuedAt: oldestQueued.createdAt } : {}),
      byStatus,
      totals: { ...this.totals },
      workers,
    };
  }

  prometheusMetrics(): string {
    const stats = this.stats();
    const lines = [
      "# HELP codex_gateway_queue_depth Number of jobs waiting in the global FIFO queue.",
      "# TYPE codex_gateway_queue_depth gauge",
      `codex_gateway_queue_depth ${stats.queued}`,
      "# HELP codex_gateway_jobs_running Number of jobs currently running.",
      "# TYPE codex_gateway_jobs_running gauge",
      `codex_gateway_jobs_running ${stats.running}`,
      "# HELP codex_gateway_jobs_retained Number of jobs retained in memory.",
      "# TYPE codex_gateway_jobs_retained gauge",
      `codex_gateway_jobs_retained ${stats.retained}`,
      "# HELP codex_gateway_accepting Whether the gateway accepts new jobs.",
      "# TYPE codex_gateway_accepting gauge",
      `codex_gateway_accepting ${stats.accepting ? 1 : 0}`,
      "# HELP codex_gateway_jobs_accepted_total Total number of accepted jobs.",
      "# TYPE codex_gateway_jobs_accepted_total counter",
      `codex_gateway_jobs_accepted_total ${this.totals.accepted}`,
      "# HELP codex_gateway_jobs_finished_total Total number of terminal jobs by status.",
      "# TYPE codex_gateway_jobs_finished_total counter",
    ];

    for (const status of ["completed", "failed", "cancelled"] as const) {
      lines.push(`codex_gateway_jobs_finished_total{status="${status}"} ${this.totals[status]}`);
    }
    lines.push(
      "# HELP codex_gateway_job_duration_seconds Job execution duration by terminal status.",
      "# TYPE codex_gateway_job_duration_seconds summary",
    );
    for (const status of ["completed", "failed", "cancelled"] as const) {
      const duration = this.durations[status];
      lines.push(
        `codex_gateway_job_duration_seconds_count{status="${status}"} ${duration.count}`,
        `codex_gateway_job_duration_seconds_sum{status="${status}"} ${duration.sumMs / 1_000}`,
      );
    }
    lines.push(
      "# HELP codex_gateway_worker_ready Whether a Codex worker is ready.",
      "# TYPE codex_gateway_worker_ready gauge",
      "# HELP codex_gateway_worker_active Number of active jobs assigned to a worker.",
      "# TYPE codex_gateway_worker_active gauge",
    );
    for (const [id, worker] of Object.entries(stats.workers)) {
      const label = escapePrometheusLabel(id);
      lines.push(
        `codex_gateway_worker_ready{worker="${label}"} ${worker.ready ? 1 : 0}`,
        `codex_gateway_worker_active{worker="${label}"} ${worker.active}`,
      );
    }
    return `${lines.join("\n")}\n`;
  }

  private ensureQueueCapacity(): void {
    const totalCapacity = this.options.maxConcurrencyPerWorker * this.workerIds.length;
    const executionSlots = Math.max(0, totalCapacity - this.runningCount());
    const waiting = Math.max(0, this.pending.length - executionSlots);
    const hasUnreservedExecutionSlot = this.pending.length < executionSlots;

    if (!hasUnreservedExecutionSlot && waiting >= this.options.maxQueue) {
      throw new QueueFullError();
    }
  }

  private scheduleDrain(): void {
    if (this.drainScheduled) {
      return;
    }
    this.drainScheduled = true;
    queueMicrotask(() => {
      this.drainScheduled = false;
      this.drain();
    });
  }

  private drain(): void {
    while (this.pending.length > 0) {
      const workerId = this.availableWorker();
      if (!workerId) {
        return;
      }

      const id = this.pending.shift();
      if (!id) {
        return;
      }
      const job = this.jobs.get(id);
      if (!job || job.status !== "queued" || job.prompt === undefined) {
        continue;
      }

      const startedAtMs = this.now();
      const controller = new AbortController();
      this.active[workerId] = (this.active[workerId] ?? 0) + 1;
      job.account = workerId;
      job.status = "running";
      job.startedAtMs = startedAtMs;
      job.startedAt = new Date(startedAtMs).toISOString();
      job.controller = controller;
      const prompt = job.prompt;

      void Promise.resolve()
        .then(() => {
          const generator = this.options.generators[workerId];
          if (!generator) {
            throw new Error(`Missing generator for worker ${workerId}`);
          }
          return generator.generateText(prompt, { signal: controller.signal });
        })
        .then((text) => {
          if (!isTerminal(job.status)) {
            job.text = text;
            this.finalize(job, "completed");
          }
        })
        .catch((error: unknown) => {
          if (!isTerminal(job.status)) {
            job.error = publicJobError(error);
            this.logger.error(`Generation job ${job.id} failed: ${safeMessage(error)}`);
            this.finalize(job, "failed");
          }
        })
        .finally(() => {
          delete job.controller;
          this.active[workerId] = Math.max(0, (this.active[workerId] ?? 1) - 1);
          this.scheduleDrain();
          this.notifyIdle();
        });
    }
  }

  private availableWorker(): string | undefined {
    const candidates = this.workerIds.filter(
      (id) =>
        this.options.generators[id]?.isReady === true &&
        (this.active[id] ?? 0) < this.options.maxConcurrencyPerWorker,
    );
    if (candidates.length === 0) {
      return undefined;
    }

    const lowestLoad = Math.min(...candidates.map((id) => this.active[id] ?? 0));
    const leastLoaded = new Set(
      candidates.filter((id) => (this.active[id] ?? 0) === lowestLoad),
    );

    for (let offset = 0; offset < this.workerIds.length; offset += 1) {
      const index = (this.nextWorkerIndex + offset) % this.workerIds.length;
      const id = this.workerIds[index];
      if (id && leastLoaded.has(id)) {
        this.nextWorkerIndex = (index + 1) % this.workerIds.length;
        return id;
      }
    }
    return candidates[0];
  }

  private finalize(job: StoredJob, status: TerminalStatus): void {
    if (job.completedAtMs !== undefined) {
      return;
    }
    const completedAtMs = this.now();
    job.status = status;
    job.completedAtMs = completedAtMs;
    job.completedAt = new Date(completedAtMs).toISOString();
    delete job.prompt;
    delete job.controller;

    this.totals[status] += 1;
    const durationMs = Math.max(0, completedAtMs - (job.startedAtMs ?? job.createdAtMs));
    this.durations[status].count += 1;
    this.durations[status].sumMs += durationMs;
    const queueMs = Math.max(0, (job.startedAtMs ?? completedAtMs) - job.createdAtMs);
    this.logger.info(
      `Generation job ${job.id} ${status} worker=${job.account ?? "unassigned"} duration_ms=${durationMs} queue_ms=${queueMs}`,
    );
  }

  private runningCount(): number {
    return Object.values(this.active).reduce((sum, count) => sum + count, 0);
  }

  private notifyIdle(): void {
    if (!this.isIdle) {
      return;
    }
    for (const waiter of [...this.idleWaiters]) {
      waiter();
    }
  }

  private cleanup(): void {
    const expiresBefore = this.now() - this.options.jobTtlMs;
    for (const [id, job] of this.jobs) {
      if (job.completedAtMs !== undefined && job.completedAtMs <= expiresBefore) {
        this.jobs.delete(id);
      }
    }
  }

  private ensureStoreCapacity(): void {
    if (this.jobs.size < this.options.maxRetainedJobs) {
      return;
    }

    const terminalJobs = [...this.jobs.values()]
      .filter((job) => job.completedAtMs !== undefined)
      .sort((left, right) => (left.completedAtMs ?? 0) - (right.completedAtMs ?? 0));
    for (const job of terminalJobs) {
      this.jobs.delete(job.id);
      if (this.jobs.size < this.options.maxRetainedJobs) {
        return;
      }
    }

    throw new GatewayError("Job store is full", 503, "job_store_full");
  }
}

function toView(job: StoredJob): JobView {
  return {
    id: job.id,
    ...(job.account ? { account: job.account } : {}),
    status: job.status,
    createdAt: job.createdAt,
    ...(job.startedAt ? { startedAt: job.startedAt } : {}),
    ...(job.completedAt ? { completedAt: job.completedAt } : {}),
    ...(job.text !== undefined ? { text: job.text } : {}),
    ...(job.error ? { error: { ...job.error } } : {}),
  };
}

function isTerminal(status: JobStatus): status is TerminalStatus {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function publicJobError(error: unknown): JobError {
  if (error instanceof GatewayError) {
    return { code: error.code, message: error.message };
  }
  return { code: "internal_error", message: "Generation failed" };
}

function safeMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function escapePrometheusLabel(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll('"', '\\"');
}
