import { describe, it, expect, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkforceService } from "./workforceService.js";
import { createWorkforcePlan } from "./workforcePlanner.js";
import { EXECUTOR_MAP } from "./roleExecutors.js";
import { runWorkforceRealLocal } from "./workforceRealLocalRunner.js";

describe("workforceService.execute — real execution path", () => {
  it("rejects a missing goal", async () => {
    const service = createWorkforceService();
    await expect(service.execute({})).rejects.toThrow(/goal/i);
  });

  it("falls back to deterministic template output without a provider", async () => {
    const service = createWorkforceService();
    const result = await service.execute({ goal: "Build a login page" });

    expect(result.status).toBe("unverified");
    expect(result.executionStatus).toBe("simulated");
    expect(result.completionVerified).toBe(false);
    expect(result.roleOutputs).toBeDefined();
    expect(Object.keys(result.roleOutputs).length).toBe(7);
    expect(result.llmDriven).toBe(false);
    expect(result.llmStats.totalCalls).toBe(7);
    expect(result.llmStats.successfulCalls).toBe(0);
    expect(result.llmStats.fallbackCalls).toBe(7);
    for (const role of Object.values(result.roleOutputs)) {
      expect(role.llmDriven).toBe(false);
      expect(role.llmFallback).toBe("no_provider");
    }
  });

  it("uses the LLM path when a provider adapter is supplied", async () => {
    const service = createWorkforceService();
    const mockAdapter = {
      async generate() {
        return { text: JSON.stringify({ roleMeta: { goal: "ok" }, summary: "llm summary" }) };
      },
    };
    const result = await service.execute(
      { goal: "Build a login page" },
      { providerAdapter: mockAdapter },
    );
    expect(result.status).toBe("unverified");
    expect(result.executionStatus).toBe("provider-analysis-unverified");
    expect(result.completionVerified).toBe(false);
    expect(result.llmDriven).toBe(true);
    expect(result.llmStats.successfulCalls).toBe(7);
    expect(result.llmStats.fallbackCalls).toBe(0);
  });

  it("fails open to template output when the provider throws", async () => {
    const service = createWorkforceService();
    const failingAdapter = {
      async generate() {
        throw new Error("provider down");
      },
    };
    const result = await service.execute(
      { goal: "Build a login page" },
      { providerAdapter: failingAdapter },
    );
    expect(result.status).toBe("unverified");
    expect(result.executionStatus).toBe("simulated");
    expect(result.completionVerified).toBe(false);
    expect(result.llmDriven).toBe(false);
    for (const role of Object.values(result.roleOutputs)) {
      expect(role.llmDriven).toBe(false);
      expect(role.llmFallback).toMatch(/^llm_error:/);
    }
  });
});

describe("workforceService.runLocal — local template orchestration", () => {
  it("records deterministic template output as simulated and unverified", async () => {
    // Isolate the plan store so this test never races with the shared default
    // store file used by other workforce tests (local-json-file persistence).
    const storePath = join(mkdtempSync(join(tmpdir(), "workforce-run-")), "workforce-plans.json");
    const service = createWorkforceService({ env: { WORKFORCE_PLAN_STORE_PATH: storePath } });
    const result = await service.runLocal({ goal: "Build a login page" }, { tenantId: "workforce-run-local" });

    expect(result.status).toBe("ready");
    expect(result.executionStatus).toBe("simulated");
    expect(result.completionVerified).toBe(false);
    expect(result.verificationReason).toMatch(/simulated, not verified real execution/i);
    expect(result.userVisibleSummary).toMatch(/确定性模板模拟/);
    expect(result.localRunExecuted).toBe(true);
    expect(result.taskQueueCreated).toBe(true);
    expect(result.taskSummary.total).toBeGreaterThan(0);
    expect(result.taskSummary.completed).toBe(0);
    expect(result.taskSummary.simulated).toBe(result.taskSummary.total);
    expect(result.taskQueue).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: "simulated", executionMode: "template-executed", completionVerified: false, completedAt: null }),
    ]));
    expect(result.taskQueue.every((task) => task.status !== "completed" && task.completionVerified === false)).toBe(true);

    // safety boundary: a local run must not touch the outside world
    expect(result.providerCallsMade).toBe(false);
    expect(result.paidApiCalled).toBe(false);
    expect(result.secretValueExposed).toBe(false);
    expect(result.rawSecretRead).toBe(false);
    expect(result.projectFileWrites).toBe(false);
    expect(result.deployExecuted).toBe(false);
    expect(result.releaseExecuted).toBe(false);
    expect(result.commitCreated).toBe(false);
    expect(result.pushExecuted).toBe(false);
    expect(result.localExecutionBoundary.evidenceFileWrites).toBe(false);
    expect(result.localExecutionBoundary.allowedEvidencePaths).toEqual([]);
    expect(result.evidencePath).toBeNull();
  });

  it("keeps preview and dry-run input explicitly simulated and unverified", async () => {
    const result = await runPreparedPlanWithTask({}, undefined, { previewOnly: true, dryRun: true });

    expect(result.executionStatus).toBe("simulated");
    expect(result.completionVerified).toBe(false);
    expect(result.taskQueue.every((task) => task.status === "simulated" && task.completionVerified === false)).toBe(true);
  });

  it("does not accept template output that claims real execution or verification", async () => {
    const claimingExecutor = vi.spyOn(EXECUTOR_MAP, "ceo").mockReturnValue({
      status: "completed",
      executionMode: "real",
      completionVerified: true,
      verificationEvidence: { verified: true },
    });
    try {
      const result = await runPreparedPlanWithTask({ roleId: "ceo" });

      expect(result.executionStatus).toBe("simulated");
      expect(result.completionVerified).toBe(false);
      expect(result.taskQueue[0]).toMatchObject({
        status: "simulated",
        executionMode: "template-executed",
        completionVerified: false,
        completedAt: null,
      });
    } finally {
      claimingExecutor.mockRestore();
    }
  });

  it("marks tasks without an executor as skipped and the aggregate unavailable", async () => {
    const result = await runPreparedPlanWithTask({ roleId: "missing-role" });

    expect(result.executionStatus).toBe("unavailable");
    expect(result.completionVerified).toBe(false);
    expect(result.userVisibleSummary).toMatch(/没有可用执行器/);
    expect(result.taskSummary).toMatchObject({ total: 1, completed: 0, noExecutor: 1 });
    expect(result.taskQueue[0]).toMatchObject({
      status: "skipped",
      executionMode: "no-executor",
      completionVerified: false,
      completedAt: null,
    });
  });

  it("marks a deterministic template executor error as failed and unverified", async () => {
    const failingExecutor = vi.spyOn(EXECUTOR_MAP, "ceo").mockImplementation(() => {
      throw new Error("template executor failed");
    });
    try {
      const result = await runPreparedPlanWithTask({ roleId: "ceo" });

      expect(result.executionStatus).toBe("failed");
      expect(result.completionVerified).toBe(false);
      expect(result.userVisibleSummary).toMatch(/模板执行器失败/);
      expect(result.taskSummary).toMatchObject({ total: 1, completed: 0, failed: 1, templateErrors: 1 });
      expect(result.taskQueue[0]).toMatchObject({
        status: "failed",
        executionMode: "template-error",
        completionVerified: false,
        completedAt: null,
      });
    } finally {
      failingExecutor.mockRestore();
    }
  });

  it("does not treat an empty task queue as verified completion", async () => {
    const result = await runPreparedPlanWithTask({}, []);

    expect(result.executionStatus).toBe("unavailable");
    expect(result.completionVerified).toBe(false);
    expect(result.taskSummary).toMatchObject({ total: 0, completed: 0 });
  });
});

async function runPreparedPlanWithTask(taskOverrides, tasks, input = {}) {
  const plan = createWorkforcePlan({ goal: "Test local task completion projection" });
  plan.taskBreakdown = tasks ?? [{
    ...plan.taskBreakdown[0],
    ...taskOverrides,
  }];
  const saved = { success: true, planId: "plan_local_completion_test", status: "saved", savedAt: new Date().toISOString(), mode: "test" };
  return runWorkforceRealLocal({ goal: plan.goal, ...input }, {
    planStore: { save: async () => saved },
    planAndSave: async () => ({ plan, saved }),
  });
}
