# Codex Text Gateway

## Quick start: hosted gateway

The current Cloud Run deployment is available at:

```text
https://codex-text-gateway-941436191445.europe-central2.run.app
```

The easiest way to use it is through
[Swagger UI](https://codex-text-gateway-941436191445.europe-central2.run.app/docs/):

1. Select **Authorize** and enter the `GATEWAY_API_TOKEN` value without the
   `Bearer` prefix. The value is stored locally in `.env` and in Google Secret
   Manager as `codex-gateway-api-token`.
2. Run `GET /v1/auth`. If worker `1` is not authenticated, run
   `POST /v1/auth/1/login`, open the returned `verificationUrl`, enter the
   `userCode`, and approve access with the ChatGPT account.
3. Run `POST /v1/generate` with a JSON body such as
   `{"prompt":"Explain TCP in one paragraph."}`. The API immediately returns a
   job `id` and `statusUrl`.
4. Poll `GET /v1/generate/{id}` until `status` becomes `completed`, `failed`, or
   `cancelled`. A completed job contains its answer in `text`.

The same flow with `curl`:

```bash
GATEWAY_URL=https://codex-text-gateway-941436191445.europe-central2.run.app
GATEWAY_API_TOKEN=replace-with-the-token-from-.env

curl -X POST "$GATEWAY_URL/v1/generate" \
  -H "Authorization: Bearer $GATEWAY_API_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"prompt":"Reply with a short greeting."}'

curl "$GATEWAY_URL/v1/generate/JOB_ID" \
  -H "Authorization: Bearer $GATEWAY_API_TOKEN"
```

Use `GET /health` for liveness and `GET /ready` for readiness. Queue contents,
job results, and Codex login state are stored only in container memory. A Cloud
Run instance replacement therefore loses jobs and requires device
authentication again.

A TypeScript HTTP gateway that maintains a dynamic pool of long-running
`codex app-server` processes and uses them exclusively for text generation.

- one App Server for each entry in `CODEX_WORKERS`;
- one global FIFO queue shared by all workers;
- an isolated login session and ephemeral `CODEX_HOME` for every worker;
- a new thread with `ephemeral: true` for every job;
- shell, MCP, apps, hooks, web search, and multi-agent features disabled;
- an empty read-only working directory;
- no volumes or persistent state;
- one image, one container, and one replica.

The App Server processes are long-running. The gateway does not resume old
conversations: it creates a new ephemeral thread for every job, deletes the
thread after receiving the response, and retains the result only in RAM.

## Worker configuration and authentication

A comma-separated list creates any number of workers:

```dotenv
CODEX_WORKERS=1,2,3,4
GATEWAY_API_TOKEN=use-a-long-random-value
```

A worker name may contain letters, digits, and `_`; it is normalized to
lowercase in the API. You can optionally override the model for individual
workers with a variable using the same worker name:

```dotenv
CODEX_MODEL_1=
CODEX_MODEL_4=
```

ChatGPT tokens are not passed through environment variables. Each worker has a
separate ephemeral `CODEX_HOME` and signs in through the official device-code
flow. By default, the gateway starts authentication automatically at startup
(`AUTO_START_LOGIN=true`). Login URLs and codes are available only through the
API protected by `GATEWAY_API_TOKEN`.

Additional settings:

```dotenv
HOST=0.0.0.0
PORT=3000
CODEX_BIN=codex
REQUEST_TIMEOUT_MS=120000
SHUTDOWN_GRACE_MS=120000
MAX_PROMPT_CHARS=100000
MAX_CONCURRENCY_PER_WORKER=1
MAX_QUEUE=100
JOB_TTL_MS=3600000
MAX_RETAINED_JOBS=1000
LOG_CODEX_STDERR=false
AUTO_START_LOGIN=true
```

The default total concurrency equals the number of workers. Increasing
`MAX_CONCURRENCY_PER_WORKER` multiplies that value, but `1` is the recommended
starting point.

## Running the gateway

Locally:

```bash
npm install
npm run build
CODEX_WORKERS=1,2 \
GATEWAY_API_TOKEN=... \
npm start
```

With Docker Compose:

```bash
cp .env.example .env
# Set CODEX_WORKERS and GATEWAY_API_TOKEN.
docker compose up --build -d
```

There is no PVC or Docker volume. Worker `CODEX_HOME` directories live on
`tmpfs` and disappear with the container, so authentication must be approved
again after every container recreation. By default, the port is published only
on `127.0.0.1`.

## Authenticating after startup

> **Before using device login, enable _Device code authorization for Codex_ in
> [ChatGPT Settings → Security](https://chatgpt.com/#settings/Security) for every
> ChatGPT account you want to connect. A single worker (`CODEX_WORKERS=1`) is
> sufficient for local testing.**

Retrieve the login URL and code for every worker:

```bash
curl http://127.0.0.1:3000/v1/auth \
  -H 'Authorization: Bearer YOUR_GATEWAY_TOKEN'
```

The response identifies each account by its worker number:

```json
{
  "allAuthenticated": false,
  "workers": {
    "1": {
      "worker": "1",
      "status": "pending",
      "loginId": "...",
      "verificationUrl": "https://...",
      "userCode": "ABCD-EFGH"
    },
    "2": {
      "worker": "2",
      "status": "pending",
      "loginId": "...",
      "verificationUrl": "https://...",
      "userCode": "IJKL-MNOP"
    }
  }
}
```

Open `verificationUrl`, enter `userCode`, and sign in with the corresponding
ChatGPT Plus or Pro account. This is the only step that requires user action;
the gateway never collects the account password or MFA credentials. After
approval, Codex sends a notification, the worker automatically becomes
`authenticated`, and queued jobs begin running.

If a code expires or `AUTO_START_LOGIN=false`, start all login flows again:

```bash
curl -X POST http://127.0.0.1:3000/v1/auth/login \
  -H 'Authorization: Bearer YOUR_GATEWAY_TOKEN'
```

For individual accounts, the worker number is part of the path:
`POST /v1/auth/1/login`, `POST /v1/auth/2/login`, and so on. `GET /v1/auth`
intentionally remains an aggregate view of every account. Cancel a pending
login with `DELETE` on the corresponding worker login endpoint. All auth
operations are also available in Swagger UI.

## Swagger and OpenAPI

Interactive documentation is available at:

```text
http://127.0.0.1:3000/docs/
```

The OpenAPI 3.1 document is available as JSON at:

```text
http://127.0.0.1:3000/openapi.json
```

Swagger UI serves assets bundled in the image and does not depend on an
external CDN. Select **Authorize** and enter only the `GATEWAY_API_TOKEN` value;
Swagger UI adds the `Bearer` prefix automatically. The documentation and API
schema are public, but they do not contain tokens or prompts.

## Job API

Every endpoint except `/health`, `/ready`, `/docs/`, and `/openapi.json`
requires:

```http
Authorization: Bearer YOUR_GATEWAY_TOKEN
```

Submit a job:

```bash
curl http://127.0.0.1:3000/v1/generate \
  -H 'Authorization: Bearer YOUR_GATEWAY_TOKEN' \
  -H 'Content-Type: application/json' \
  -d '{"prompt":"Explain the difference between TCP and UDP."}'
```

`POST` returns `202 Accepted` without waiting for the model:

```json
{
  "id": "...",
  "status": "queued",
  "createdAt": "...",
  "statusUrl": "/v1/generate/..."
}
```

Poll the status and result:

```bash
curl http://127.0.0.1:3000/v1/generate/JOB_ID \
  -H 'Authorization: Bearer YOUR_GATEWAY_TOKEN'
```

Job states are `queued`, `running`, `completed`, `failed`, and `cancelled`.
After execution starts, the response includes `account`, identifying the
assigned worker. A completed job contains `text`; a failed job contains
`error`. Active jobs include `Retry-After: 1`.

Cancel a queued or running job:

```bash
curl -X DELETE http://127.0.0.1:3000/v1/generate/JOB_ID \
  -H 'Authorization: Bearer YOUR_GATEWAY_TOKEN'
```

Cancelling an active job sends `turn/interrupt` to its App Server. Cancellation
is idempotent for jobs that have already reached a terminal state.

## Queue statistics and metrics

All requests enter one global FIFO queue. The oldest job is assigned to the
least-loaded ready worker. `MAX_QUEUE` limits the number of waiting jobs beyond
those currently executing; exceeding the limit returns `429 queue_full`.

Queue statistics:

```bash
curl http://127.0.0.1:3000/v1/queue \
  -H 'Authorization: Bearer YOUR_GATEWAY_TOKEN'
```

The response includes queue depth, running and retained job counts, historical
counters, and the readiness, load, and capacity of every worker.

Prometheus metrics:

```bash
curl http://127.0.0.1:3000/metrics \
  -H 'Authorization: Bearer YOUR_GATEWAY_TOKEN'
```

Exported metrics include:

- `codex_gateway_queue_depth`;
- `codex_gateway_jobs_running`;
- `codex_gateway_jobs_accepted_total`;
- `codex_gateway_jobs_finished_total{status=...}`;
- `codex_gateway_job_duration_seconds` count and sum;
- `codex_gateway_worker_ready{worker=...}`;
- `codex_gateway_worker_active{worker=...}`.

Each completed job produces one log line containing the job ID, status, worker,
queue time, and execution time. Prompts and tokens are never logged.

## Health, readiness, and graceful shutdown

- `GET /health` means the HTTP process is alive;
- `GET /ready` means the gateway accepts jobs and every worker is ready;
- during shutdown, `/ready` returns `503` and new jobs receive
  `503 shutting_down`.

The legacy `/healthz` and `/readyz` aliases remain available when running
locally. Cloud Run reserves some paths ending in `z`, so hosted callers must
use `/health` and `/ready`.

On `SIGTERM`, the gateway stops accepting new jobs while continuing to serve
polling requests. It waits up to `SHUTDOWN_GRACE_MS` for the queue to drain,
then cancels remaining jobs, stops the App Servers, and exits. Compose uses
`stop_grace_period=130s`, which exceeds the application's default 120-second
grace period.

## Restarts and state loss

When a container is recreated, the old process receives `SIGTERM`, stops
accepting jobs, and attempts to finish outstanding work during the grace
period. The new container creates empty login directories, starts device login,
and waits for account approval.

The queue and job results live in RAM, so they cannot be retrieved after the
old container exits. Restart-safe job delivery would require an external queue
or database such as Redis or PostgreSQL, which this design intentionally avoids.

## Single replica and resource usage

Compose declares `replicas: 1`. Do not scale this version horizontally: each
replica would have a separate queue, and a `GET` request could reach a process
that does not know the requested job ID.

In local measurements, one idle App Server used approximately 55 MiB of RSS.
Memory grows roughly linearly with the worker count, plus Node.js, container,
queued-prompt, and active-response overhead. The default 1 GiB limit is a
reasonable starting point for a few workers. Increase `MEM_LIMIT`, `PIDS_LIMIT`,
`CPU_LIMIT`, and optionally `TMPFS_SIZE` for larger pools.

## Text-only guarantees

Workers start with `shell_tool`, `unified_exec`, `apps`, `hooks`, `multi_agent`,
and `remote_plugin` disabled. Web search is disabled, the sandbox is read-only,
and the working directory is empty. The gateway also interrupts a turn if the
App Server reports tool activity or an interactive request despite these
restrictions.

This is not a general-purpose App Server proxy: its API returns only a completed
text response from the agent.
