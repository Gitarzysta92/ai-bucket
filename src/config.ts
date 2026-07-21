import { resolve } from "node:path";

export interface GatewayConfig {
  host: string;
  port: number;
  apiToken: string;
  codexBin: string;
  codexHomeBase: string;
  emptyCwd: string;
  requestTimeoutMs: number;
  shutdownGraceMs: number;
  maxPromptChars: number;
  maxConcurrencyPerWorker: number;
  maxQueue: number;
  jobTtlMs: number;
  maxRetainedJobs: number;
  logCodexStderr: boolean;
  autoStartLogin: boolean;
  workers: WorkerConfig[];
}

export interface WorkerConfig {
  id: string;
  codexHome: string;
  model?: string;
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function integer(name: string, fallback: number, minimum: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < minimum) {
    throw new Error(`${name} must be an integer greater than or equal to ${minimum}`);
  }
  return parsed;
}

function optional(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value || undefined;
}

function boolean(name: string, fallback: boolean): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) {
    return fallback;
  }
  if (raw === "true") {
    return true;
  }
  if (raw === "false") {
    return false;
  }
  throw new Error(`${name} must be true or false`);
}

export function loadConfig(): GatewayConfig {
  const codexHomeBase = resolve(process.env.CODEX_HOME_BASE ?? "/tmp/codex-text-gateway");

  return {
    host: process.env.HOST?.trim() || "0.0.0.0",
    port: integer("PORT", 3000, 1),
    apiToken: required("GATEWAY_API_TOKEN"),
    codexBin: process.env.CODEX_BIN?.trim() || "codex",
    codexHomeBase,
    emptyCwd: resolve(process.env.CODEX_EMPTY_CWD ?? `${codexHomeBase}/empty`),
    requestTimeoutMs: integer("REQUEST_TIMEOUT_MS", 120_000, 1_000),
    shutdownGraceMs: integer("SHUTDOWN_GRACE_MS", 120_000, 0),
    maxPromptChars: integer("MAX_PROMPT_CHARS", 100_000, 1),
    maxConcurrencyPerWorker: integer("MAX_CONCURRENCY_PER_WORKER", 1, 1),
    maxQueue: integer("MAX_QUEUE", 100, 0),
    jobTtlMs: integer("JOB_TTL_MS", 3_600_000, 1_000),
    maxRetainedJobs: integer("MAX_RETAINED_JOBS", 1_000, 1),
    logCodexStderr: process.env.LOG_CODEX_STDERR === "true",
    autoStartLogin: boolean("AUTO_START_LOGIN", true),
    workers: discoverWorkers(codexHomeBase),
  };
}

function discoverWorkers(codexHomeBase: string): WorkerConfig[] {
  const configuredWorkers = required("CODEX_WORKERS")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const workers = new Map<string, WorkerConfig>();

  for (const suffix of configuredWorkers) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_]*$/.test(suffix)) {
      throw new Error(`Invalid Codex worker name: ${suffix}`);
    }
    const id = suffix.toLowerCase();
    if (workers.has(id)) {
      throw new Error(`Duplicate Codex worker id after normalization: ${id}`);
    }

    const model = optional(`CODEX_MODEL_${suffix}`);
    workers.set(id, {
      id,
      codexHome: `${codexHomeBase}/worker-${id}`,
      ...(model ? { model } : {}),
    });
  }

  const result = [...workers.values()].sort((left, right) => left.id.localeCompare(right.id));
  if (result.length === 0) {
    throw new Error("CODEX_WORKERS must contain at least one worker name");
  }
  return result;
}
