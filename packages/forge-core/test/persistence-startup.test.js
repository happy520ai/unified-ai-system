import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AgentPoolManager } from "../src/agent-pool/index.js";

const sandboxExecutor = Object.freeze({ getStatus: () => ({ status: "test" }) });

test("configured Forge persistence load failure blocks startup and is visible in status", async () => {
  const root = await mkdtemp(join(process.cwd(), ".tmp-forge-persistence-"));
  const statePath = join(root, "cost.json");
  await writeFile(statePath, "{broken", "utf8");
  const pool = new AgentPoolManager({
    projectRoot: root,
    config: { cost: { persistencePath: statePath } },
    enableVerification: false,
    enableCodeIntel: false,
    sandboxExecutor,
  });

  try {
    await assert.rejects(pool.start(), { code: "FORGE_PERSISTENCE_LOAD_FAILED" });
    assert.deepEqual(pool.getStatus().persistence, {
      status: "failed",
      modules: ["costAttribution"],
      failed: [{ name: "costAttribution", code: "SyntaxError" }],
    });
  } finally {
    await pool.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});
