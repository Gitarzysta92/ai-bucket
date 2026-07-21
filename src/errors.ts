export class GatewayError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly code: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "GatewayError";
  }
}

export class AppServerError extends GatewayError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, 502, "app_server_error", options);
    this.name = "AppServerError";
  }
}

export class GenerationTimeoutError extends GatewayError {
  constructor(message = "Codex generation timed out") {
    super(message, 504, "generation_timeout");
    this.name = "GenerationTimeoutError";
  }
}

export class QueueFullError extends GatewayError {
  constructor(account?: string) {
    super(
      account ? `Queue for account ${account} is full` : "Generation queue is full",
      429,
      "queue_full",
    );
    this.name = "QueueFullError";
  }
}

export class RequestAbortedError extends GatewayError {
  constructor() {
    super("Request was aborted", 499, "request_aborted");
    this.name = "RequestAbortedError";
  }
}
