import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const sourceDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(sourceDir, "../../..");
const entrypoint = resolve(sourceDir, "index.js");

function delay(milliseconds) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}

test("stdio EOF stops the managed runtime while startup is pending", async () => {
  const child = spawn(process.execPath, [entrypoint], {
    cwd: repoRoot,
    windowsHide: true,
    env: {
      ...process.env,
      AI_GATEWAY_MCP_URL: "",
      AI_GATEWAY_PROVIDER_MODE: "fake",
      AI_GATEWAY_REAL_PROVIDER_ENABLED: "false",
      PME_ENTERPRISE_AUTH_ENABLED: "false",
      PME_RUNTIME_CREDENTIAL_STORE_MODE: "memory",
      MCP_SERVICE_LOG_FILE: "",
      MCP_SUPERVISED: "",
    },
    stdio: ["pipe", "ignore", "pipe"],
  });

  let readinessText = "";
  let readinessObserved = false;
  let resolveReady;
  const ready = new Promise((resolvePromise) => {
    resolveReady = resolvePromise;
  });
  const exit = once(child, "exit").then(([code, signal]) => ({ code, signal }));

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    readinessText = `${readinessText}${chunk}`.slice(-256);
    if (readinessText.includes("ready on stdio")) {
      readinessObserved = true;
      resolveReady();
    }
  });

  const readyTimeout = setTimeout(resolveReady, 5_000);
  await ready;
  clearTimeout(readyTimeout);
  if (!readinessObserved) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await Promise.race([exit, delay(3_000)]);
    assert.fail("MCP process did not announce stdio readiness.");
  }
  child.stdin.end();

  let exitTimeout;
  const outcome = await Promise.race([
    exit,
    new Promise((resolvePromise) => {
      exitTimeout = setTimeout(() => resolvePromise({ timeout: true }), 20_000);
    }),
  ]);
  clearTimeout(exitTimeout);

  if (outcome.timeout) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await Promise.race([exit, delay(3_000)]);
    assert.fail("MCP process did not exit after stdio EOF.");
  }

  assert.equal(outcome.code, 0);
  assert.equal(outcome.signal, null);
});
