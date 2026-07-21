import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../src/config.js";

test("discovers any number of workers from CODEX_WORKERS", () => {
  const original = new Map<string, string | undefined>();
  const touched = new Set<string>([
    "GATEWAY_API_TOKEN",
    "CODEX_WORKERS",
    "CODEX_MODEL_2",
    "AUTO_START_LOGIN",
  ]);
  for (const name of touched) {
    original.set(name, process.env[name]);
    delete process.env[name];
  }

  try {
    process.env.GATEWAY_API_TOKEN = "gateway";
    process.env.CODEX_WORKERS = "1,2,3";
    process.env.CODEX_MODEL_2 = "test-model";
    process.env.AUTO_START_LOGIN = "false";

    const config = loadConfig();
    assert.deepEqual(
      config.workers.map((worker) => worker.id),
      ["1", "2", "3"],
    );
    assert.equal(config.workers[1]?.model, "test-model");
    assert.equal(config.maxConcurrencyPerWorker, 1);
    assert.equal(config.autoStartLogin, false);
  } finally {
    for (const name of touched) {
      const value = original.get(name);
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
});
