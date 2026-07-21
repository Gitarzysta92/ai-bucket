import { AppServerClient } from "./app-server-client.js";
import { loadConfig } from "./config.js";
import { createGatewayServer } from "./http-server.js";
import { GenerationQueue } from "./job-queue.js";

const config = loadConfig();
let notifyWorkersChanged = () => {};

const clients: Record<string, AppServerClient> = Object.fromEntries(
  config.workers.map((worker) => [
    worker.id,
    new AppServerClient({
      account: worker.id,
      codexHome: worker.codexHome,
      emptyCwd: config.emptyCwd,
      codexBin: config.codexBin,
      ...(worker.model ? { model: worker.model } : {}),
      requestTimeoutMs: config.requestTimeoutMs,
      maxConcurrency: config.maxConcurrencyPerWorker,
      maxQueue: 0,
      logStderr: config.logCodexStderr,
      onReadinessChanged: () => notifyWorkersChanged(),
    }),
  ]),
);

const jobs = new GenerationQueue({
  generators: clients,
  maxConcurrencyPerWorker: config.maxConcurrencyPerWorker,
  maxQueue: config.maxQueue,
  jobTtlMs: config.jobTtlMs,
  maxRetainedJobs: config.maxRetainedJobs,
});
notifyWorkersChanged = () => jobs.workersChanged();

const server = createGatewayServer({
  apiToken: config.apiToken,
  maxPromptChars: config.maxPromptChars,
  jobs,
  generators: clients,
  authWorkers: clients,
});

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  jobs.beginShutdown();
  console.info(`Received ${signal}; stopped accepting new jobs`);

  const drained = await jobs.waitForIdle(config.shutdownGraceMs);
  if (!drained) {
    const stats = jobs.stats();
    console.warn(
      `Shutdown grace expired; cancelling queued=${stats.queued} running=${stats.running}`,
    );
    jobs.cancelAll();
    await jobs.waitForIdle(5_000);
  }

  await closeServer();
  await Promise.allSettled(Object.values(clients).map((client) => client.stop()));
  console.info("Codex Text Gateway stopped");
}

function closeServer(): Promise<void> {
  if (!server.listening) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => server.close(() => resolve()));
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void shutdown(signal).finally(() => process.exit(0));
  });
}

try {
  await Promise.all(Object.values(clients).map((client) => client.start()));
  if (config.autoStartLogin) {
    const loginResults = await Promise.allSettled(
      Object.values(clients).map((client) => client.startDeviceLogin()),
    );
    for (const [index, result] of loginResults.entries()) {
      if (result.status === "rejected") {
        const worker = config.workers[index];
        console.error(
          `Failed to start device login for ${worker?.id ?? "unknown"}: ${String(result.reason)}`,
        );
      }
    }
  }
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.removeListener("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(config.port, config.host);
  });
  console.info(
    `Codex Text Gateway listening on http://${config.host}:${config.port} with ${config.workers.length} workers`,
  );
} catch (error) {
  jobs.beginShutdown();
  jobs.cancelAll();
  await Promise.allSettled(Object.values(clients).map((client) => client.stop()));
  throw error;
}
