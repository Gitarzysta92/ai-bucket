import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { GatewayError } from "./errors.js";
import { GenerationQueue, type TextGenerator } from "./job-queue.js";
import { createOpenApiDocument } from "./openapi.js";
import { getSwaggerAsset } from "./swagger-ui.js";
import type { WorkerAuthState } from "./app-server-client.js";

export interface AuthWorker {
  readonly isReady: boolean;
  getAuthState(): WorkerAuthState;
  startDeviceLogin(): Promise<WorkerAuthState>;
  cancelDeviceLogin(): Promise<WorkerAuthState>;
}

export interface HttpServerOptions {
  apiToken: string;
  maxPromptChars: number;
  jobs: GenerationQueue;
  generators: Record<string, TextGenerator>;
  authWorkers: Record<string, AuthWorker>;
  logger?: Pick<Console, "info" | "warn" | "error">;
}

interface GenerateBody {
  prompt: string;
}

export function createGatewayServer(options: HttpServerOptions): Server {
  const logger = options.logger ?? console;
  const openApiDocument = createOpenApiDocument(options.maxPromptChars);

  return createServer(async (request, response) => {
    const requestId = randomUUID();
    response.setHeader("X-Request-Id", requestId);
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Cache-Control", "no-store");

    try {
      const url = new URL(request.url ?? "/", "http://localhost");

      if (request.method === "GET" && url.pathname === "/openapi.json") {
        sendJson(response, 200, openApiDocument);
        return;
      }

      if (request.method === "GET" && url.pathname === "/docs") {
        response.statusCode = 308;
        response.setHeader("Location", "/docs/");
        response.end();
        return;
      }

      if (request.method === "GET" && url.pathname.startsWith("/docs/")) {
        const asset = await getSwaggerAsset(url.pathname);
        if (!asset) {
          throw new GatewayError("Not found", 404, "not_found");
        }
        response.setHeader(
          "Content-Security-Policy",
          "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:",
        );
        response.setHeader("Referrer-Policy", "no-referrer");
        sendBody(response, 200, asset.body, asset.contentType);
        return;
      }

      if (
        request.method === "GET" &&
        (url.pathname === "/health" || url.pathname === "/healthz")
      ) {
        sendJson(response, 200, { status: "ok" });
        return;
      }

      if (
        request.method === "GET" &&
        (url.pathname === "/ready" || url.pathname === "/readyz")
      ) {
        const workers = Object.fromEntries(
          Object.entries(options.generators).map(([id, generator]) => [id, generator.isReady]),
        );
        const ready = options.jobs.isAccepting && Object.values(workers).every(Boolean);
        sendJson(response, ready ? 200 : 503, {
          status: ready ? "ready" : "not_ready",
          accepting: options.jobs.isAccepting,
          workers,
        });
        return;
      }

      if (request.method === "GET" && url.pathname === "/v1/auth") {
        authorize(request, options.apiToken);
        sendJson(response, 200, authOverview(options.authWorkers));
        return;
      }

      if (request.method === "POST" && url.pathname === "/v1/auth/login") {
        authorize(request, options.apiToken);
        await Promise.all(
          Object.values(options.authWorkers).map((worker) => worker.startDeviceLogin()),
        );
        const overview = authOverview(options.authWorkers);
        sendJson(response, overview.allAuthenticated ? 200 : 202, overview);
        return;
      }

      const loginMatch = /^\/v1\/auth\/([a-z0-9_]+)\/login$/.exec(url.pathname);
      if ((request.method === "POST" || request.method === "DELETE") && loginMatch) {
        authorize(request, options.apiToken);
        const workerId = loginMatch[1];
        const worker = workerId ? options.authWorkers[workerId] : undefined;
        if (!worker) {
          throw new GatewayError("Codex worker not found", 404, "worker_not_found");
        }
        const state =
          request.method === "POST"
            ? await worker.startDeviceLogin()
            : await worker.cancelDeviceLogin();
        sendJson(response, state.status === "pending" ? 202 : 200, state);
        return;
      }

      if (request.method === "GET" && url.pathname === "/v1/queue") {
        authorize(request, options.apiToken);
        sendJson(response, 200, options.jobs.stats());
        return;
      }

      if (request.method === "GET" && url.pathname === "/metrics") {
        authorize(request, options.apiToken);
        sendText(
          response,
          200,
          options.jobs.prometheusMetrics(),
          "text/plain; version=0.0.4; charset=utf-8",
        );
        return;
      }

      if (request.method === "POST" && url.pathname === "/v1/generate") {
        authorize(request, options.apiToken);
        const body = await readGenerateBody(request, options.maxPromptChars);
        const job = options.jobs.enqueue(body.prompt);
        const statusUrl = `/v1/generate/${job.id}`;
        response.setHeader("Location", statusUrl);
        sendJson(response, 202, { ...job, statusUrl });
        return;
      }

      const statusMatch = /^\/v1\/generate\/([0-9a-f-]+)$/.exec(url.pathname);
      if ((request.method === "GET" || request.method === "DELETE") && statusMatch) {
        authorize(request, options.apiToken);
        const id = statusMatch[1];
        if (!id) {
          throw new GatewayError("Not found", 404, "not_found");
        }
        const job =
          request.method === "DELETE" ? options.jobs.cancel(id) : options.jobs.get(id);
        if (!job) {
          throw new GatewayError("Generation job not found", 404, "job_not_found");
        }
        if (job.status === "queued" || job.status === "running") {
          response.setHeader("Retry-After", "1");
        }
        sendJson(response, 200, job);
        return;
      }

      throw new GatewayError("Not found", 404, "not_found");
    } catch (error) {
      const gatewayError = normalizeError(error);
      if (gatewayError.statusCode >= 500) {
        logger.error(`[${requestId}] ${gatewayError.message}`);
      }
      if (!response.headersSent && !response.destroyed) {
        sendJson(response, gatewayError.statusCode, {
          error: gatewayError.code,
          message: gatewayError.message,
          requestId,
        });
      }
    }
  });
}

function authOverview(workers: Record<string, AuthWorker>): {
  allAuthenticated: boolean;
  workers: Record<string, WorkerAuthState>;
} {
  const states = Object.fromEntries(
    Object.entries(workers).map(([id, worker]) => [id, worker.getAuthState()]),
  );
  return {
    allAuthenticated: Object.values(states).every((state) => state.status === "authenticated"),
    workers: states,
  };
}

function authorize(request: IncomingMessage, expectedToken: string): void {
  const header = request.headers.authorization;
  if (!header?.startsWith("Bearer ")) {
    throw new GatewayError("Unauthorized", 401, "unauthorized");
  }
  const actualToken = header.slice("Bearer ".length);
  const actual = Buffer.from(actualToken);
  const expected = Buffer.from(expectedToken);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new GatewayError("Unauthorized", 401, "unauthorized");
  }
}

async function readGenerateBody(request: IncomingMessage, maxPromptChars: number): Promise<GenerateBody> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  const maxBodyBytes = Math.max(maxPromptChars * 4 + 1_024, 4_096);

  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > maxBodyBytes) {
      throw new GatewayError("Request body is too large", 413, "body_too_large");
    }
    chunks.push(buffer);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new GatewayError("Body must be valid JSON", 400, "invalid_json");
  }

  if (!isObject(parsed) || typeof parsed.prompt !== "string" || parsed.prompt.trim().length === 0) {
    throw new GatewayError("prompt must be a non-empty string", 400, "invalid_prompt");
  }
  if (parsed.prompt.length > maxPromptChars) {
    throw new GatewayError(
      `prompt must not exceed ${maxPromptChars} characters`,
      400,
      "prompt_too_long",
    );
  }

  return { prompt: parsed.prompt };
}

function sendJson(response: ServerResponse, statusCode: number, payload: unknown): void {
  sendText(response, statusCode, JSON.stringify(payload), "application/json; charset=utf-8");
}

function sendText(
  response: ServerResponse,
  statusCode: number,
  body: string,
  contentType: string,
): void {
  sendBody(response, statusCode, body, contentType);
}

function sendBody(
  response: ServerResponse,
  statusCode: number,
  body: Buffer | string,
  contentType: string,
): void {
  response.statusCode = statusCode;
  response.setHeader("Content-Type", contentType);
  response.setHeader("Content-Length", Buffer.byteLength(body));
  response.end(body);
}

function normalizeError(error: unknown): GatewayError {
  if (error instanceof GatewayError) {
    return error;
  }
  return new GatewayError("Internal server error", 500, "internal_error", {
    cause: error,
  });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
