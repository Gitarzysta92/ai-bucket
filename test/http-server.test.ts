import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test from "node:test";
import {
  createGatewayServer,
  type AuthWorker,
} from "../src/http-server.js";
import type { WorkerAuthState } from "../src/app-server-client.js";
import { GenerationQueue, type JobView, type QueueStats, type TextGenerator } from "../src/job-queue.js";

class FakeGenerator implements TextGenerator {
  readonly isReady = true;

  constructor(private readonly prefix: string) {}

  async generateText(prompt: string): Promise<string> {
    return `${this.prefix}:${prompt}`;
  }
}

class AbortableGenerator implements TextGenerator {
  readonly isReady = true;

  async generateText(_prompt: string, options?: { signal?: AbortSignal }): Promise<string> {
    return new Promise<string>((_resolve, reject) => {
      const abort = () => reject(new Error("aborted"));
      if (options?.signal?.aborted) {
        abort();
      } else {
        options?.signal?.addEventListener("abort", abort, { once: true });
      }
    });
  }
}

class FakeAuthWorker implements AuthWorker {
  readonly isReady = true;

  constructor(private state: WorkerAuthState) {}

  getAuthState(): WorkerAuthState {
    return { ...this.state };
  }

  async startDeviceLogin(): Promise<WorkerAuthState> {
    if (this.state.status !== "authenticated") {
      this.state = {
        worker: this.state.worker,
        status: "pending",
        loginId: `login-${this.state.worker}`,
        verificationUrl: "https://example.com/device",
        userCode: "TEST-CODE",
      };
    }
    return this.getAuthState();
  }

  async cancelDeviceLogin(): Promise<WorkerAuthState> {
    this.state = { worker: this.state.worker, status: "unauthenticated" };
    return this.getAuthState();
  }
}

function authenticatedWorkers(generators: Record<string, TextGenerator>): Record<string, AuthWorker> {
  return Object.fromEntries(
    Object.keys(generators).map((id) => [
      id,
      new FakeAuthWorker({ worker: id, status: "authenticated", planType: "plus" }),
    ]),
  );
}

async function withServer(
  operation: (baseUrl: string, jobs: GenerationQueue) => Promise<void>,
  generators: Record<string, TextGenerator> = {
    a: new FakeGenerator("a"),
    b: new FakeGenerator("b"),
  },
  authWorkers: Record<string, AuthWorker> = authenticatedWorkers(generators),
): Promise<void> {
  const jobs = new GenerationQueue({
    generators,
    maxConcurrencyPerWorker: 1,
    maxQueue: 10,
    jobTtlMs: 60_000,
    maxRetainedJobs: 100,
    logger: { info() {}, error() {} },
  });
  const server = createGatewayServer({
    apiToken: "gateway-secret",
    maxPromptChars: 100,
    jobs,
    generators,
    authWorkers,
    logger: { info() {}, warn() {}, error() {} },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await operation(`http://127.0.0.1:${port}`, jobs);
  } finally {
    jobs.cancelAll();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("accepts a job and returns its completed result through polling", async () => {
  await withServer(async (baseUrl) => {
    const accepted = await postJob(baseUrl, "hello");
    assert.equal(accepted.response.status, 202);
    assert.equal(accepted.response.headers.get("location"), accepted.job.statusUrl);
    assert.equal(accepted.job.account, undefined);

    const completed = await waitForTerminalJob(baseUrl, accepted.job.statusUrl);
    assert.equal(completed.status, "completed");
    assert.equal(completed.account, "a");
    assert.equal(completed.text, "a:hello");
  });
});

test("exposes authenticated queue statistics and Prometheus metrics", async () => {
  await withServer(async (baseUrl) => {
    const accepted = await postJob(baseUrl, "metrics");
    await waitForTerminalJob(baseUrl, accepted.job.statusUrl);

    const statsResponse = await authenticatedFetch(`${baseUrl}/v1/queue`);
    assert.equal(statsResponse.status, 200);
    const stats = (await statsResponse.json()) as QueueStats;
    assert.equal(stats.totals.accepted, 1);
    assert.equal(stats.totals.completed, 1);
    assert.deepEqual(Object.keys(stats.workers), ["a", "b"]);

    const metricsResponse = await authenticatedFetch(`${baseUrl}/metrics`);
    assert.equal(metricsResponse.status, 200);
    assert.match(await metricsResponse.text(), /codex_gateway_jobs_accepted_total 1/);
  });
});

test("cancels a job through DELETE", async () => {
  await withServer(async (baseUrl) => {
    const accepted = await postJob(baseUrl, "cancel-me");
    const cancelledResponse = await authenticatedFetch(`${baseUrl}${accepted.job.statusUrl}`, {
      method: "DELETE",
    });
    assert.equal(cancelledResponse.status, 200);
    const cancelled = (await cancelledResponse.json()) as JobView;
    assert.equal(cancelled.status, "cancelled");
  }, { worker: new AbortableGenerator() });
});

test("protects job and operational endpoints with bearer authentication", async () => {
  await withServer(async (baseUrl) => {
    const post = await fetch(`${baseUrl}/v1/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "hello" }),
    });
    assert.equal(post.status, 401);
    assert.equal((await fetch(`${baseUrl}/v1/queue`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/metrics`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/v1/auth`)).status, 401);
  });
});

test("serves Cloud Run-safe and legacy health endpoints", async () => {
  await withServer(async (baseUrl) => {
    for (const path of ["/health", "/healthz"]) {
      const response = await fetch(`${baseUrl}${path}`);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { status: "ok" });
    }

    for (const path of ["/ready", "/readyz"]) {
      assert.equal((await fetch(`${baseUrl}${path}`)).status, 200);
    }
  });
});

test("starts and reports ChatGPT device login through the auth API", async () => {
  const generators = { "1": new FakeGenerator("1") };
  const authWorkers = {
    "1": new FakeAuthWorker({ worker: "1", status: "unauthenticated" }),
  };
  await withServer(async (baseUrl) => {
    const started = await authenticatedFetch(`${baseUrl}/v1/auth/1/login`, { method: "POST" });
    assert.equal(started.status, 202);
    const state = (await started.json()) as WorkerAuthState;
    assert.equal(state.status, "pending");
    assert.equal(state.userCode, "TEST-CODE");

    const overviewResponse = await authenticatedFetch(`${baseUrl}/v1/auth`);
    assert.equal(overviewResponse.status, 200);
    const overview = (await overviewResponse.json()) as {
      allAuthenticated: boolean;
      workers: Record<string, WorkerAuthState>;
    };
    assert.equal(overview.allAuthenticated, false);
    assert.equal(overview.workers["1"]?.verificationUrl, "https://example.com/device");
  }, generators, authWorkers);
});

test("serves the OpenAPI document and local Swagger UI assets", async () => {
  await withServer(async (baseUrl) => {
    const specResponse = await fetch(`${baseUrl}/openapi.json`);
    assert.equal(specResponse.status, 200);
    const spec = (await specResponse.json()) as {
      openapi: string;
      paths: Record<string, unknown>;
      components: { securitySchemes: Record<string, unknown> };
    };
    assert.equal(spec.openapi, "3.1.0");
    assert.ok(spec.paths["/v1/generate"]);
    assert.ok(spec.paths["/v1/generate/{id}"]);
    assert.ok(spec.paths["/v1/auth"]);
    assert.ok(spec.paths["/v1/auth/{worker}/login"]);
    assert.ok(spec.paths["/health"]);
    assert.ok(spec.paths["/ready"]);
    assert.ok(spec.components.securitySchemes.bearerAuth);

    const redirect = await fetch(`${baseUrl}/docs`, { redirect: "manual" });
    assert.equal(redirect.status, 308);
    assert.equal(redirect.headers.get("location"), "/docs/");

    const docs = await fetch(`${baseUrl}/docs/`);
    assert.equal(docs.status, 200);
    assert.match(await docs.text(), /Codex Text Gateway API/);

    const css = await fetch(`${baseUrl}/docs/swagger-ui.css`);
    assert.equal(css.status, 200);
    assert.match(css.headers.get("content-type") ?? "", /^text\/css/);
    assert.ok((await css.arrayBuffer()).byteLength > 1_000);
  });
});

test("stops accepting jobs and reports not-ready during graceful shutdown", async () => {
  await withServer(async (baseUrl, jobs) => {
    jobs.beginShutdown();

    const readiness = await fetch(`${baseUrl}/ready`);
    assert.equal(readiness.status, 503);
    const readinessBody = (await readiness.json()) as { accepting: boolean };
    assert.equal(readinessBody.accepting, false);

    const rejected = await authenticatedFetch(`${baseUrl}/v1/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "too-late" }),
    });
    assert.equal(rejected.status, 503);
    assert.equal(((await rejected.json()) as { error: string }).error, "shutting_down");
  });
});

async function postJob(baseUrl: string, prompt: string) {
  const response = await authenticatedFetch(`${baseUrl}/v1/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt }),
  });
  const job = (await response.json()) as JobView & { statusUrl: string };
  return { response, job };
}

function authenticatedFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("Authorization", "Bearer gateway-secret");
  return fetch(url, { ...init, headers });
}

async function waitForTerminalJob(baseUrl: string, statusUrl: string): Promise<JobView> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const response = await authenticatedFetch(`${baseUrl}${statusUrl}`);
    assert.equal(response.status, 200);
    const job = (await response.json()) as JobView;
    if (job.status === "completed" || job.status === "failed" || job.status === "cancelled") {
      return job;
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error("Job did not reach a terminal state");
}
