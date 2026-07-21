import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { AppServerClient } from "../src/app-server-client.js";

const fixture = fileURLToPath(new URL("./fixtures/mock-codex.mjs", import.meta.url));
const quietLogger = { info() {}, warn() {}, error() {} };

async function createClient(unauthenticated = false) {
  const root = await mkdtemp(join(tmpdir(), "codex-text-gateway-test-"));
  const client = new AppServerClient({
    account: "test",
    codexHome: join(root, "home"),
    emptyCwd: join(root, "empty"),
    codexBin: process.execPath,
    binaryArgsPrefix: [fixture, ...(unauthenticated ? ["--unauthenticated"] : [])],
    requestTimeoutMs: 5_000,
    maxConcurrency: 1,
    maxQueue: 10,
    logger: quietLogger,
  });
  await client.start();
  return { client, root };
}

test("returns only the completed agent text", async () => {
  const { client, root } = await createClient();
  try {
    assert.equal(client.isReady, true);
    assert.equal(await client.generateText("hello"), "answer:hello");
  } finally {
    await client.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test("completes ChatGPT device login and makes the worker ready", async () => {
  const { client, root } = await createClient(true);
  try {
    assert.equal(client.isReady, false);
    const pending = await client.startDeviceLogin();
    assert.equal(pending.status, "pending");
    assert.equal(pending.verificationUrl, "https://example.com/device");
    assert.equal(pending.userCode, "TEST-CODE");

    for (let attempt = 0; attempt < 50 && !client.isReady; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(client.isReady, true);
    assert.equal(client.getAuthState().status, "authenticated");
    assert.equal(client.getAuthState().planType, "plus");
  } finally {
    await client.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test("interrupts a turn when Codex reports tool activity", async () => {
  const { client, root } = await createClient();
  try {
    await assert.rejects(client.generateText("TRIGGER_TOOL"), /Blocked non-text Codex activity/);
  } finally {
    await client.stop();
    await rm(root, { recursive: true, force: true });
  }
});
