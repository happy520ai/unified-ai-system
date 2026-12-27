import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { join } from "node:path";

const root = fileURLToPath(new URL("../", import.meta.url));
const entrypoint = join(root, "tools", "real-provider-smoke.mjs");

function runSmoke(overrides = {}) {
  const env = { ...process.env };
  for (const [name, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[name];
    else env[name] = value;
  }
  const result = spawnSync(process.execPath, [entrypoint], {
    cwd: root,
    env,
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(result.error, undefined, result.error?.message);
  return { ...result, report: JSON.parse(result.stdout) };
}

test("credential-free smoke is explicit and cannot claim a provider call", () => {
  const { status, report } = runSmoke({
    OPENAI_API_KEY: undefined,
    OPENAI_BASE_URL: undefined,
    OPENAI_MODEL: undefined,
  });

  assert.equal(status, 0);
  assert.equal(report.skipped, true);
  assert.equal(report.realProviderCallMade, false);
  assert.equal(report.realProviderCallBoundary, "not_reached");
});

test("SSRF rejection is reported before the provider boundary", () => {
  const { status, report } = runSmoke({
    OPENAI_API_KEY: "test-placeholder",
    OPENAI_BASE_URL: "https://127.0.0.1/v1",
    OPENAI_MODEL: "test-model",
    REAL_PROVIDER_SMOKE_TIMEOUT_MS: "5000",
  });

  assert.equal(status, 1);
  assert.equal(report.ok, false);
  assert.deepEqual(report.failures.map((failure) => failure.code), ["OPENAI_SSRF_BLOCKED"]);
  assert.equal(report.realProviderCallMade, false);
  assert.equal(report.realProviderCallBoundary, "not_reached");
});
