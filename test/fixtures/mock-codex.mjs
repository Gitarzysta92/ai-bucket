#!/usr/bin/env node

import { createInterface } from "node:readline";

const lines = createInterface({ input: process.stdin });
let nextThread = 1;
let nextTurn = 1;
let nextLogin = 1;
let authenticated = !process.argv.includes("--unauthenticated");
const pendingLogins = new Set();

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

lines.on("line", (line) => {
  const message = JSON.parse(line);

  if (message.method === "initialize") {
    send({
      id: message.id,
      result: {
        userAgent: "mock-codex/1.0",
        codexHome: process.env.CODEX_HOME,
        platformFamily: "unix",
        platformOs: "linux",
      },
    });
    return;
  }

  if (message.method === "initialized") {
    return;
  }

  if (message.method === "account/read") {
    send({
      id: message.id,
      result: {
        account: authenticated
          ? { type: "chatgpt", email: "test@example.com", planType: "plus" }
          : null,
        requiresOpenaiAuth: true,
      },
    });
    return;
  }

  if (message.method === "account/login/start") {
    if (message.params?.type !== "chatgptDeviceCode") {
      send({ id: message.id, error: { code: -1, message: "wrong login method" } });
      return;
    }
    const loginId = `login-${nextLogin++}`;
    pendingLogins.add(loginId);
    send({
      id: message.id,
      result: {
        type: "chatgptDeviceCode",
        loginId,
        verificationUrl: "https://example.com/device",
        userCode: "TEST-CODE",
      },
    });
    setTimeout(() => {
      if (!pendingLogins.delete(loginId)) {
        return;
      }
      authenticated = true;
      send({
        method: "account/login/completed",
        params: { loginId, success: true, error: null },
      });
    }, 10);
    return;
  }

  if (message.method === "account/login/cancel") {
    const cancelled = pendingLogins.delete(message.params?.loginId);
    send({
      id: message.id,
      result: { status: cancelled ? "canceled" : "notFound" },
    });
    return;
  }

  if (message.method === "thread/start") {
    if (
      message.params?.ephemeral !== true ||
      message.params?.sandbox !== "read-only" ||
      message.params?.approvalPolicy !== "never"
    ) {
      send({ id: message.id, error: { code: -1, message: "unsafe thread config" } });
      return;
    }
    const id = `thread-${nextThread++}`;
    send({ id: message.id, result: { thread: { id } } });
    return;
  }

  if (message.method === "turn/start") {
    const turnId = `turn-${nextTurn++}`;
    const threadId = message.params.threadId;
    const prompt = message.params.input?.[0]?.text ?? "";
    send({ id: message.id, result: { turn: { id: turnId, status: "inProgress", items: [] } } });

    queueMicrotask(() => {
      if (prompt === "TRIGGER_TOOL") {
        send({
          method: "item/started",
          params: {
            threadId,
            turnId,
            item: {
              id: "tool-1",
              type: "commandExecution",
              command: "echo forbidden",
              commandActions: [],
              cwd: "/empty",
              status: "inProgress",
            },
          },
        });
        return;
      }

      const text = `answer:${prompt}`;
      send({
        method: "item/agentMessage/delta",
        params: { threadId, turnId, itemId: "message-1", delta: text },
      });
      send({
        method: "item/completed",
        params: {
          threadId,
          turnId,
          completedAtMs: Date.now(),
          item: { id: "message-1", type: "agentMessage", text },
        },
      });
      send({
        method: "turn/completed",
        params: {
          threadId,
          turn: { id: turnId, status: "completed", items: [] },
        },
      });
    });
    return;
  }

  if (message.method === "turn/interrupt") {
    send({ id: message.id, result: {} });
    return;
  }

  if (message.method === "thread/delete") {
    send({ id: message.id, result: {} });
    return;
  }

  send({ id: message.id, error: { code: -32601, message: "method not found" } });
});
