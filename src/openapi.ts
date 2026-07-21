export function createOpenApiDocument(maxPromptChars: number): Record<string, unknown> {
  return {
    openapi: "3.1.0",
    info: {
      title: "Codex Text Gateway API",
      version: "0.1.0",
      description:
        "Asynchronous text-generation gateway backed by a dynamic pool of Codex App Server workers.",
    },
    servers: [{ url: "/" }],
    tags: [
      { name: "Jobs", description: "Submit, poll and cancel generation jobs." },
      { name: "Authentication", description: "Complete ChatGPT device login for Codex workers." },
      { name: "Operations", description: "Queue statistics, metrics and health endpoints." },
      { name: "Documentation", description: "Machine-readable and interactive API documentation." },
    ],
    security: [{ bearerAuth: [] }],
    paths: {
      "/v1/auth": {
        get: {
          tags: ["Authentication"],
          summary: "Get authentication state for every worker",
          operationId: "getWorkerAuthentication",
          responses: {
            "200": {
              description: "Current in-memory device-login state.",
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/AuthOverview" } },
              },
            },
            "401": { $ref: "#/components/responses/Unauthorized" },
          },
        },
      },
      "/v1/auth/login": {
        post: {
          tags: ["Authentication"],
          summary: "Start device login for all unauthenticated workers",
          operationId: "startAllWorkerLogins",
          responses: {
            "200": {
              description: "All workers were already authenticated.",
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/AuthOverview" } },
              },
            },
            "202": {
              description: "One or more device logins are waiting for user approval.",
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/AuthOverview" } },
              },
            },
            "401": { $ref: "#/components/responses/Unauthorized" },
            "502": { $ref: "#/components/responses/AppServerFailure" },
          },
        },
      },
      "/v1/auth/{worker}/login": {
        parameters: [{ $ref: "#/components/parameters/WorkerId" }],
        post: {
          tags: ["Authentication"],
          summary: "Start device login for one worker",
          operationId: "startWorkerLogin",
          responses: {
            "200": {
              description: "The worker was already authenticated.",
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/WorkerAuthState" } },
              },
            },
            "202": {
              description: "Open verificationUrl and enter userCode to approve the login.",
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/WorkerAuthState" } },
              },
            },
            "401": { $ref: "#/components/responses/Unauthorized" },
            "404": { $ref: "#/components/responses/WorkerNotFound" },
            "502": { $ref: "#/components/responses/AppServerFailure" },
          },
        },
        delete: {
          tags: ["Authentication"],
          summary: "Cancel a pending device login",
          operationId: "cancelWorkerLogin",
          responses: {
            "200": {
              description: "Current worker authentication state.",
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/WorkerAuthState" } },
              },
            },
            "401": { $ref: "#/components/responses/Unauthorized" },
            "404": { $ref: "#/components/responses/WorkerNotFound" },
            "502": { $ref: "#/components/responses/AppServerFailure" },
          },
        },
      },
      "/v1/generate": {
        post: {
          tags: ["Jobs"],
          summary: "Submit a generation job",
          operationId: "submitGenerationJob",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/GenerateRequest" },
                example: { prompt: "Explain the difference between TCP and UDP." },
              },
            },
          },
          responses: {
            "202": {
              description: "Job accepted.",
              headers: {
                Location: {
                  description: "Relative URL used to poll the job.",
                  schema: { type: "string" },
                },
              },
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/AcceptedJob" } },
              },
            },
            "400": { $ref: "#/components/responses/BadRequest" },
            "401": { $ref: "#/components/responses/Unauthorized" },
            "413": { $ref: "#/components/responses/PayloadTooLarge" },
            "429": { $ref: "#/components/responses/QueueFull" },
            "503": { $ref: "#/components/responses/Unavailable" },
          },
        },
      },
      "/v1/generate/{id}": {
        parameters: [{ $ref: "#/components/parameters/JobId" }],
        get: {
          tags: ["Jobs"],
          summary: "Get job status and result",
          operationId: "getGenerationJob",
          responses: {
            "200": {
              description: "Current job representation.",
              headers: {
                "Retry-After": {
                  description: "Polling delay in seconds, present for queued and running jobs.",
                  schema: { type: "integer", example: 1 },
                },
              },
              content: { "application/json": { schema: { $ref: "#/components/schemas/Job" } } },
            },
            "401": { $ref: "#/components/responses/Unauthorized" },
            "404": { $ref: "#/components/responses/JobNotFound" },
          },
        },
        delete: {
          tags: ["Jobs"],
          summary: "Cancel a queued or running job",
          description: "Idempotent for jobs that already reached a terminal state.",
          operationId: "cancelGenerationJob",
          responses: {
            "200": {
              description: "Cancelled or already-terminal job representation.",
              content: { "application/json": { schema: { $ref: "#/components/schemas/Job" } } },
            },
            "401": { $ref: "#/components/responses/Unauthorized" },
            "404": { $ref: "#/components/responses/JobNotFound" },
          },
        },
      },
      "/v1/queue": {
        get: {
          tags: ["Operations"],
          summary: "Get queue and worker statistics",
          operationId: "getQueueStats",
          responses: {
            "200": {
              description: "Current in-memory queue statistics.",
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/QueueStats" } },
              },
            },
            "401": { $ref: "#/components/responses/Unauthorized" },
          },
        },
      },
      "/metrics": {
        get: {
          tags: ["Operations"],
          summary: "Get Prometheus metrics",
          operationId: "getPrometheusMetrics",
          responses: {
            "200": {
              description: "Prometheus text exposition format.",
              content: {
                "text/plain": {
                  schema: { type: "string" },
                  example: "codex_gateway_queue_depth 0\n",
                },
              },
            },
            "401": { $ref: "#/components/responses/Unauthorized" },
          },
        },
      },
      "/healthz": {
        get: {
          tags: ["Operations"],
          summary: "Liveness probe",
          operationId: "getHealth",
          security: [],
          responses: {
            "200": {
              description: "HTTP process is alive.",
              content: { "application/json": { schema: { $ref: "#/components/schemas/Health" } } },
            },
          },
        },
      },
      "/readyz": {
        get: {
          tags: ["Operations"],
          summary: "Readiness probe",
          operationId: "getReadiness",
          security: [],
          responses: {
            "200": {
              description: "Gateway accepts jobs and all workers are ready.",
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/Readiness" } },
              },
            },
            "503": {
              description: "Gateway is draining or at least one worker is not ready.",
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/Readiness" } },
              },
            },
          },
        },
      },
      "/openapi.json": {
        get: {
          tags: ["Documentation"],
          summary: "Get the OpenAPI document",
          operationId: "getOpenApiDocument",
          security: [],
          responses: {
            "200": {
              description: "OpenAPI 3.1 document.",
              content: { "application/json": { schema: { type: "object" } } },
            },
          },
        },
      },
      "/docs/": {
        get: {
          tags: ["Documentation"],
          summary: "Open Swagger UI",
          operationId: "getSwaggerUi",
          security: [],
          responses: {
            "200": {
              description: "Swagger UI HTML.",
              content: { "text/html": { schema: { type: "string" } } },
            },
          },
        },
      },
    },
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          bearerFormat: "opaque gateway token",
          description: "Value of GATEWAY_API_TOKEN.",
        },
      },
      parameters: {
        JobId: {
          name: "id",
          in: "path",
          required: true,
          description: "Generation job UUID.",
          schema: { type: "string", format: "uuid" },
        },
        WorkerId: {
          name: "worker",
          in: "path",
          required: true,
          description: "Normalized worker id from CODEX_WORKERS.",
          schema: { type: "string", pattern: "^[a-z0-9_]+$", example: "1" },
        },
      },
      schemas: {
        WorkerAuthStatus: {
          type: "string",
          enum: ["starting", "unauthenticated", "pending", "authenticated", "failed"],
        },
        WorkerAuthState: {
          type: "object",
          additionalProperties: false,
          required: ["worker", "status"],
          properties: {
            worker: { type: "string" },
            status: { $ref: "#/components/schemas/WorkerAuthStatus" },
            loginId: { type: "string" },
            verificationUrl: { type: "string", format: "uri" },
            userCode: { type: "string" },
            email: { type: "string", format: "email" },
            planType: { type: "string" },
            error: { type: "string" },
          },
        },
        AuthOverview: {
          type: "object",
          additionalProperties: false,
          required: ["allAuthenticated", "workers"],
          properties: {
            allAuthenticated: { type: "boolean" },
            workers: {
              type: "object",
              additionalProperties: { $ref: "#/components/schemas/WorkerAuthState" },
            },
          },
        },
        GenerateRequest: {
          type: "object",
          additionalProperties: false,
          required: ["prompt"],
          properties: {
            prompt: {
              type: "string",
              minLength: 1,
              maxLength: maxPromptChars,
              description: "Text request sent to the first available Codex worker.",
            },
          },
        },
        JobStatus: {
          type: "string",
          enum: ["queued", "running", "completed", "failed", "cancelled"],
        },
        JobError: {
          type: "object",
          additionalProperties: false,
          required: ["code", "message"],
          properties: {
            code: { type: "string" },
            message: { type: "string" },
          },
        },
        Job: {
          type: "object",
          required: ["id", "status", "createdAt"],
          properties: {
            id: { type: "string", format: "uuid" },
            account: {
              type: "string",
              description: "Worker id; present after the job starts.",
            },
            status: { $ref: "#/components/schemas/JobStatus" },
            createdAt: { type: "string", format: "date-time" },
            startedAt: { type: "string", format: "date-time" },
            completedAt: { type: "string", format: "date-time" },
            text: { type: "string", description: "Present for completed jobs." },
            error: { $ref: "#/components/schemas/JobError" },
          },
        },
        AcceptedJob: {
          allOf: [
            { $ref: "#/components/schemas/Job" },
            {
              type: "object",
              required: ["statusUrl"],
              properties: { statusUrl: { type: "string", format: "uri-reference" } },
            },
          ],
        },
        WorkerStats: {
          type: "object",
          additionalProperties: false,
          required: ["ready", "active", "capacity"],
          properties: {
            ready: { type: "boolean" },
            active: { type: "integer", minimum: 0 },
            capacity: { type: "integer", minimum: 1 },
          },
        },
        QueueStats: {
          type: "object",
          required: [
            "accepting",
            "maxQueue",
            "maxConcurrencyPerWorker",
            "queued",
            "running",
            "retained",
            "byStatus",
            "totals",
            "workers",
          ],
          properties: {
            accepting: { type: "boolean" },
            maxQueue: { type: "integer", minimum: 0 },
            maxConcurrencyPerWorker: { type: "integer", minimum: 1 },
            queued: { type: "integer", minimum: 0 },
            running: { type: "integer", minimum: 0 },
            retained: { type: "integer", minimum: 0 },
            oldestQueuedAt: { type: "string", format: "date-time" },
            byStatus: {
              type: "object",
              additionalProperties: { type: "integer", minimum: 0 },
            },
            totals: {
              type: "object",
              additionalProperties: false,
              required: ["accepted", "completed", "failed", "cancelled"],
              properties: {
                accepted: { type: "integer", minimum: 0 },
                completed: { type: "integer", minimum: 0 },
                failed: { type: "integer", minimum: 0 },
                cancelled: { type: "integer", minimum: 0 },
              },
            },
            workers: {
              type: "object",
              additionalProperties: { $ref: "#/components/schemas/WorkerStats" },
            },
          },
        },
        Health: {
          type: "object",
          additionalProperties: false,
          required: ["status"],
          properties: { status: { type: "string", const: "ok" } },
        },
        Readiness: {
          type: "object",
          additionalProperties: false,
          required: ["status", "accepting", "workers"],
          properties: {
            status: { type: "string", enum: ["ready", "not_ready"] },
            accepting: { type: "boolean" },
            workers: { type: "object", additionalProperties: { type: "boolean" } },
          },
        },
        ErrorResponse: {
          type: "object",
          additionalProperties: false,
          required: ["error", "message", "requestId"],
          properties: {
            error: { type: "string" },
            message: { type: "string" },
            requestId: { type: "string", format: "uuid" },
          },
        },
      },
      responses: {
        BadRequest: errorResponse("Invalid request."),
        Unauthorized: errorResponse("Missing or invalid bearer token."),
        PayloadTooLarge: errorResponse("Request body exceeds the configured limit."),
        QueueFull: errorResponse("Global FIFO queue is full."),
        Unavailable: errorResponse("Gateway is shutting down or cannot accept the job."),
        JobNotFound: errorResponse("Job id is unknown or its retained result has expired."),
        WorkerNotFound: errorResponse("Worker id is unknown."),
        AppServerFailure: errorResponse("Codex App Server rejected or failed the login request."),
      },
    },
  };
}

function errorResponse(description: string): Record<string, unknown> {
  return {
    description,
    content: {
      "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } },
    },
  };
}
