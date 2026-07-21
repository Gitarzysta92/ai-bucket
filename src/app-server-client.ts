import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { chmod, mkdir } from "node:fs/promises";
import { createInterface, type Interface } from "node:readline";
import { AppServerError, GenerationTimeoutError, RequestAbortedError } from "./errors.js";
import { Semaphore } from "./semaphore.js";

type JsonObject = Record<string, unknown>;

interface JsonRpcResponse {
  id: number;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

interface JsonRpcNotification {
  method: string;
  params?: JsonObject;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface ActiveTurn {
  threadId: string;
  turnId?: string;
  deltaText: string;
  finalText?: string;
  settled: boolean;
  resolve: (text: string) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  signal?: AbortSignal;
  onAbort?: () => void;
}

export interface AppServerClientOptions {
  account: string;
  codexHome: string;
  emptyCwd: string;
  codexBin?: string;
  binaryArgsPrefix?: string[];
  model?: string;
  requestTimeoutMs: number;
  maxConcurrency: number;
  maxQueue: number;
  logStderr?: boolean;
  logger?: Pick<Console, "info" | "warn" | "error">;
  onReadinessChanged?: () => void;
}

export interface GenerateOptions {
  signal?: AbortSignal;
}

export type WorkerAuthStatus =
  | "starting"
  | "unauthenticated"
  | "pending"
  | "authenticated"
  | "failed";

export interface WorkerAuthState {
  worker: string;
  status: WorkerAuthStatus;
  loginId?: string;
  verificationUrl?: string;
  userCode?: string;
  email?: string;
  planType?: string;
  error?: string;
}

const ALLOWED_ITEM_TYPES = new Set(["userMessage", "agentMessage", "reasoning", "plan"]);

const TEXT_ONLY_INSTRUCTIONS = [
  "Return only a textual answer to the user's request.",
  "Do not call tools, execute commands, read or write files, browse the web, use MCP, use apps, create goals, or spawn agents.",
  "Do not describe tool use or propose performing actions later.",
].join(" ");

export class AppServerClient {
  private readonly logger: Pick<Console, "info" | "warn" | "error">;
  private readonly semaphore: Semaphore;
  private child: ChildProcessWithoutNullStreams | undefined;
  private stdoutLines: Interface | undefined;
  private stderrLines: Interface | undefined;
  private startPromise: Promise<void> | undefined;
  private processReady = false;
  private authState: WorkerAuthState;
  private stopping = false;
  private nextRequestId = 1;
  private restartTimer: NodeJS.Timeout | undefined;
  private restartAttempt = 0;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly activeTurns = new Map<string, ActiveTurn>();
  private readonly completedLogins = new Map<
    string,
    { success: boolean; error?: string }
  >();

  constructor(private readonly options: AppServerClientOptions) {
    this.logger = options.logger ?? console;
    this.semaphore = new Semaphore(options.account, options.maxConcurrency, options.maxQueue);
    this.authState = { worker: options.account, status: "starting" };
  }

  get isReady(): boolean {
    return this.processReady && this.authState.status === "authenticated";
  }

  getAuthState(): WorkerAuthState {
    return { ...this.authState };
  }

  async start(): Promise<void> {
    if (this.processReady && this.child) {
      return;
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    this.stopping = false;
    this.startPromise = this.boot().finally(() => {
      this.startPromise = undefined;
    });
    return this.startPromise;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.setProcessReady(false);
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }

    const child = this.child;
    if (!child) {
      return;
    }

    await new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      const killTimer = setTimeout(() => {
        child.kill("SIGKILL");
      }, 3_000);
      killTimer.unref();
      child.once("close", () => {
        clearTimeout(killTimer);
        resolve();
      });
      child.kill("SIGTERM");
    });
  }

  async generateText(prompt: string, options: GenerateOptions = {}): Promise<string> {
    return this.semaphore.run(() => this.generateTextInternal(prompt, options.signal), options.signal);
  }

  async startDeviceLogin(): Promise<WorkerAuthState> {
    await this.start();
    if (this.authState.status === "authenticated" || this.authState.status === "pending") {
      return this.getAuthState();
    }

    const result = asObject(
      await this.request("account/login/start", { type: "chatgptDeviceCode" }, 15_000),
    );
    if (result.type !== "chatgptDeviceCode") {
      throw new AppServerError("Codex App Server did not start a ChatGPT device login");
    }

    const loginId = asString(result.loginId, "Device login did not return loginId");
    this.setAuthState({
      worker: this.options.account,
      status: "pending",
      loginId,
      verificationUrl: asString(
        result.verificationUrl,
        "Device login did not return verificationUrl",
      ),
      userCode: asString(result.userCode, "Device login did not return userCode"),
    });
    const earlyCompletion = this.completedLogins.get(loginId);
    if (earlyCompletion) {
      this.completedLogins.delete(loginId);
      void this.completeDeviceLogin(loginId, earlyCompletion.success, earlyCompletion.error);
    }
    return this.getAuthState();
  }

  async cancelDeviceLogin(): Promise<WorkerAuthState> {
    const loginId = this.authState.loginId;
    if (this.authState.status !== "pending" || !loginId) {
      return this.getAuthState();
    }
    await this.request("account/login/cancel", { loginId }, 15_000);
    this.setAuthState({ worker: this.options.account, status: "unauthenticated" });
    return this.getAuthState();
  }

  private async boot(): Promise<void> {
    await mkdir(this.options.codexHome, { recursive: true, mode: 0o700 });
    await mkdir(`${this.options.codexHome}/tmp`, { recursive: true, mode: 0o700 });
    await mkdir(this.options.emptyCwd, { recursive: true, mode: 0o555 });
    await chmod(this.options.emptyCwd, 0o555);

    const appServerArgs = [
      "app-server",
      "--listen",
      "stdio://",
      "--strict-config",
      "-c",
      'sandbox_mode="read-only"',
      "-c",
      'approval_policy="never"',
      "-c",
      'web_search="disabled"',
      "--disable",
      "shell_tool",
      "--disable",
      "unified_exec",
      "--disable",
      "shell_snapshot",
      "--disable",
      "apps",
      "--disable",
      "hooks",
      "--disable",
      "multi_agent",
      "--disable",
      "remote_plugin",
      "--disable",
      "goals",
    ];
    const args = [...(this.options.binaryArgsPrefix ?? []), ...appServerArgs];

    const child = spawn(this.options.codexBin ?? "codex", args, {
      cwd: this.options.emptyCwd,
      env: this.childEnvironment(),
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;

    this.stdoutLines = createInterface({ input: child.stdout });
    this.stdoutLines.on("line", (line) => this.handleLine(line));
    this.stderrLines = createInterface({ input: child.stderr });
    this.stderrLines.on("line", (line) => {
      if (this.options.logStderr) {
        this.logger.warn(`[codex:${this.options.account}] ${line}`);
      }
    });
    child.once("error", (error) => this.handleProcessFailure(error));
    child.once("close", (code, signal) => {
      this.handleProcessExit(child, code, signal);
    });

    try {
      await this.request(
        "initialize",
        {
          clientInfo: {
            name: "codex_text_gateway",
            title: "Codex Text Gateway",
            version: "0.1.0",
          },
          capabilities: {
            experimentalApi: false,
          },
        },
        15_000,
      );
      this.notify("initialized", {});
      this.setProcessReady(true);
      this.restartAttempt = 0;
      await this.refreshAuthState().catch((error) => {
        this.setAuthState({
          worker: this.options.account,
          status: "failed",
          error: `Cannot read Codex authentication state: ${safeMessage(error)}`,
        });
      });
      this.logger.info(`Codex App Server ${this.options.account} is initialized`);
    } catch (error) {
      child.kill("SIGTERM");
      throw new AppServerError(`Failed to initialize Codex App Server ${this.options.account}`, {
        cause: error,
      });
    }
  }

  private childEnvironment(): NodeJS.ProcessEnv {
    const source = process.env;
    const env: NodeJS.ProcessEnv = {
      PATH: source.PATH,
      HOME: this.options.codexHome,
      TMPDIR: `${this.options.codexHome}/tmp`,
      CODEX_HOME: this.options.codexHome,
      RUST_LOG: source.RUST_LOG ?? "error",
    };

    for (const name of [
      "CODEX_CA_CERTIFICATE",
      "SSL_CERT_FILE",
      "HTTPS_PROXY",
      "HTTP_PROXY",
      "NO_PROXY",
      "https_proxy",
      "http_proxy",
      "no_proxy",
      "LANG",
      "LC_ALL",
      "TZ",
    ]) {
      if (source[name] !== undefined) {
        env[name] = source[name];
      }
    }

    return env;
  }

  private async generateTextInternal(prompt: string, signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) {
      throw new RequestAbortedError();
    }
    await this.start();
    if (!this.isReady) {
      throw new AppServerError(`Codex worker ${this.options.account} is not authenticated`);
    }

    const threadResult = asObject(
      await this.request("thread/start", {
        ephemeral: true,
        cwd: this.options.emptyCwd,
        sandbox: "read-only",
        approvalPolicy: "never",
        developerInstructions: TEXT_ONLY_INSTRUCTIONS,
        ...(this.options.model ? { model: this.options.model } : {}),
      }),
    );
    const thread = asObject(threadResult.thread);
    const threadId = asString(thread.id, "thread/start did not return thread.id");

    if (signal?.aborted) {
      await this.request("thread/delete", { threadId }, 10_000).catch(() => undefined);
      throw new RequestAbortedError();
    }

    let active: ActiveTurn | undefined;
    const completion = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        const current = this.activeTurns.get(threadId);
        if (current) {
          void this.abortActiveTurn(current, new GenerationTimeoutError());
        }
      }, this.options.requestTimeoutMs);
      timer.unref();
      active = {
        threadId,
        deltaText: "",
        settled: false,
        resolve,
        reject,
        timer,
        ...(signal ? { signal } : {}),
      };
      this.activeTurns.set(threadId, active);
    });

    if (!active) {
      throw new AppServerError("Failed to allocate active turn state");
    }

    if (signal) {
      active.onAbort = () => {
        void this.abortActiveTurn(active as ActiveTurn, new RequestAbortedError());
      };
      signal.addEventListener("abort", active.onAbort, { once: true });
      if (signal.aborted) {
        void this.abortActiveTurn(active, new RequestAbortedError());
      }
    }

    try {
      const turnResult = asObject(
        await this.request(
          "turn/start",
          {
            threadId,
            input: [{ type: "text", text: prompt }],
          },
          30_000,
        ),
      );
      const turn = asObject(turnResult.turn);
      active.turnId = asString(turn.id, "turn/start did not return turn.id");
      if (active.settled && this.processReady) {
        await this.request(
          "turn/interrupt",
          { threadId: active.threadId, turnId: active.turnId },
          5_000,
        ).catch(() => undefined);
      }
      return await completion;
    } catch (error) {
      const normalized = error instanceof Error ? error : new AppServerError(String(error));
      if (!active.settled) {
        this.settleActiveTurn(active, normalized);
      }
      await completion.catch(() => undefined);
      throw normalized;
    } finally {
      this.activeTurns.delete(threadId);
      clearTimeout(active.timer);
      if (active.signal && active.onAbort) {
        active.signal.removeEventListener("abort", active.onAbort);
      }
      if (this.processReady) {
        await this.request("thread/delete", { threadId }, 10_000).catch((error) => {
          this.logger.warn(`Failed to delete ephemeral thread ${threadId}: ${safeMessage(error)}`);
        });
      }
    }
  }

  private handleLine(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      this.logger.warn(`Ignoring invalid JSON from Codex App Server ${this.options.account}`);
      return;
    }

    if (!isObject(message)) {
      return;
    }

    if (typeof message.method === "string") {
      if (typeof message.id === "number") {
        this.handleServerRequest(message.id, message.method, message.params);
        return;
      }
      this.handleNotification(message as unknown as JsonRpcNotification);
      return;
    }

    if (typeof message.id === "number") {
      this.handleResponse(message as unknown as JsonRpcResponse);
    }
  }

  private handleServerRequest(id: number, method: string, rawParams: unknown): void {
    const params = isObject(rawParams) ? rawParams : {};
    const threadId = typeof params.threadId === "string" ? params.threadId : undefined;
    const active = threadId ? this.activeTurns.get(threadId) : undefined;
    if (active) {
      void this.abortActiveTurn(
        active,
        new AppServerError(`Blocked interactive Codex request: ${method}`),
      );
    }
    this.write({
      id,
      error: {
        code: -32601,
        message: "Interactive and tool requests are disabled",
      },
    });
  }

  private handleResponse(response: JsonRpcResponse): void {
    const pending = this.pending.get(response.id);
    if (!pending) {
      return;
    }
    this.pending.delete(response.id);
    clearTimeout(pending.timer);

    if (response.error) {
      pending.reject(
        new AppServerError(
          `App Server request failed: ${response.error.message ?? `error ${response.error.code ?? "unknown"}`}`,
        ),
      );
      return;
    }
    pending.resolve(response.result);
  }

  private handleNotification(notification: JsonRpcNotification): void {
    const params = notification.params ?? {};

    if (notification.method === "account/login/completed") {
      const loginId = typeof params.loginId === "string" ? params.loginId : undefined;
      const success = params.success === true;
      const error = typeof params.error === "string" ? params.error : undefined;
      if (loginId) {
        if (this.authState.status === "pending" && this.authState.loginId === loginId) {
          void this.completeDeviceLogin(loginId, success, error);
        } else {
          this.completedLogins.set(loginId, { success, ...(error ? { error } : {}) });
        }
      }
      return;
    }

    const threadId = typeof params.threadId === "string" ? params.threadId : undefined;
    const active = threadId ? this.activeTurns.get(threadId) : undefined;
    if (!active || active.settled) {
      return;
    }

    if (notification.method === "item/agentMessage/delta" && typeof params.delta === "string") {
      active.deltaText += params.delta;
      return;
    }

    if (notification.method === "item/started" || notification.method === "item/completed") {
      const item = isObject(params.item) ? params.item : undefined;
      const itemType = item && typeof item.type === "string" ? item.type : undefined;
      if (itemType && !ALLOWED_ITEM_TYPES.has(itemType)) {
        void this.abortActiveTurn(
          active,
          new AppServerError(`Blocked non-text Codex activity: ${itemType}`),
        );
        return;
      }
      if (
        notification.method === "item/completed" &&
        itemType === "agentMessage" &&
        typeof item?.text === "string"
      ) {
        active.finalText = item.text;
      }
      return;
    }

    if (notification.method === "error") {
      if (params.willRetry === true) {
        return;
      }
      const error = isObject(params.error) ? params.error : undefined;
      const message = error && typeof error.message === "string" ? error.message : "Codex turn failed";
      this.settleActiveTurn(active, new AppServerError(message));
      return;
    }

    if (notification.method === "turn/completed") {
      const turn = isObject(params.turn) ? params.turn : undefined;
      const status = turn && typeof turn.status === "string" ? turn.status : "failed";
      if (status !== "completed") {
        const turnError = turn && isObject(turn.error) ? turn.error : undefined;
        const message =
          turnError && typeof turnError.message === "string"
            ? turnError.message
            : `Codex turn ended with status ${status}`;
        this.settleActiveTurn(active, new AppServerError(message));
        return;
      }

      const text = (active.finalText ?? active.deltaText).trim();
      if (!text) {
        this.settleActiveTurn(active, new AppServerError("Codex completed without a textual response"));
        return;
      }
      this.settleActiveTurn(active, undefined, text);
    }
  }

  private async abortActiveTurn(active: ActiveTurn, error: Error): Promise<void> {
    if (active.settled) {
      return;
    }
    if (active.turnId && this.processReady) {
      await this.request(
        "turn/interrupt",
        { threadId: active.threadId, turnId: active.turnId },
        5_000,
      ).catch(() => undefined);
    }
    this.settleActiveTurn(active, error);
  }

  private settleActiveTurn(active: ActiveTurn, error?: Error, text?: string): void {
    if (active.settled) {
      return;
    }
    active.settled = true;
    clearTimeout(active.timer);
    if (error) {
      active.reject(error);
    } else {
      active.resolve(text ?? "");
    }
  }

  private request(method: string, params: JsonObject, timeoutMs = 15_000): Promise<unknown> {
    const id = this.nextRequestId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new AppServerError(`App Server request timed out: ${method}`));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.write({ method, id, params });
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  private notify(method: string, params: JsonObject): void {
    this.write({ method, params });
  }

  private write(message: JsonObject): void {
    const child = this.child;
    if (!child || child.stdin.destroyed || !child.stdin.writable) {
      throw new AppServerError(`Codex App Server ${this.options.account} is not writable`);
    }
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private handleProcessFailure(error: Error): void {
    this.logger.error(`Codex App Server ${this.options.account} process error: ${safeMessage(error)}`);
  }

  private handleProcessExit(
    child: ChildProcessWithoutNullStreams,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (this.child !== child) {
      return;
    }
    this.child = undefined;
    this.setProcessReady(false);
    this.stdoutLines?.close();
    this.stderrLines?.close();
    this.stdoutLines = undefined;
    this.stderrLines = undefined;

    const error = new AppServerError(
      `Codex App Server ${this.options.account} exited (${signal ?? code ?? "unknown"})`,
    );
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    for (const active of this.activeTurns.values()) {
      this.settleActiveTurn(active, error);
    }

    if (!this.stopping) {
      this.logger.warn(error.message);
      this.scheduleRestart();
    }
  }

  private async refreshAuthState(): Promise<void> {
    const result = asObject(await this.request("account/read", { refreshToken: false }, 15_000));
    if (!isObject(result.account)) {
      this.setAuthState({ worker: this.options.account, status: "unauthenticated" });
      return;
    }

    const account = result.account;
    this.setAuthState({
      worker: this.options.account,
      status: "authenticated",
      ...(typeof account.email === "string" ? { email: account.email } : {}),
      ...(typeof account.planType === "string" ? { planType: account.planType } : {}),
    });
  }

  private async completeDeviceLogin(
    loginId: string,
    success: boolean,
    error?: string,
  ): Promise<void> {
    if (this.authState.status !== "pending" || this.authState.loginId !== loginId) {
      return;
    }
    if (!success) {
      this.setAuthState({
        worker: this.options.account,
        status: "failed",
        error: error ?? "ChatGPT device login failed",
      });
      return;
    }

    try {
      await this.refreshAuthState();
    } catch (refreshError) {
      this.setAuthState({
        worker: this.options.account,
        status: "failed",
        error: `Login completed but account state could not be read: ${safeMessage(refreshError)}`,
      });
    }
  }

  private setProcessReady(ready: boolean): void {
    this.processReady = ready;
    if (!ready) {
      this.authState = { worker: this.options.account, status: "starting" };
    }
    this.options.onReadinessChanged?.();
  }

  private setAuthState(state: WorkerAuthState): void {
    this.authState = state;
    this.options.onReadinessChanged?.();
  }

  private scheduleRestart(): void {
    if (this.stopping || this.restartTimer) {
      return;
    }
    const delay = Math.min(1_000 * 2 ** this.restartAttempt, 30_000);
    this.restartAttempt += 1;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      void this.start().catch((error) => {
        this.logger.error(
          `Failed to restart Codex App Server ${this.options.account}: ${safeMessage(error)}`,
        );
        this.scheduleRestart();
      });
    }, delay);
    this.restartTimer.unref();
  }
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asObject(value: unknown): JsonObject {
  if (!isObject(value)) {
    throw new AppServerError("App Server returned an invalid object");
  }
  return value;
}

function asString(value: unknown, message: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new AppServerError(message);
  }
  return value;
}

function safeMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
