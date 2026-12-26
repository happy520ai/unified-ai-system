import { describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGatewayApplication } from "../application/createGatewayApplication.js";
import { createDefaultPerUserModePolicy } from "../governance/perUserModePolicy.js";
import { executeThreeModeRequest } from "./modeRuntimeExecutor.js";

const request = {
  requestId: "three-mode-route-budget-test",
  userId: "budget-user",
  mode: "normal",
  input: { content: "test request" },
  modelSelection: { selectedModelId: "not-used" },
};

describe("Three Mode runtime usage reservation", () => {
  it("fails closed when authenticated user usage reaches quota before provider work, ignoring body userId", async () => {
    const root = await mkdtemp(join(tmpdir(), "three-mode-runtime-"));
    const application = createGatewayApplication({
      AI_GATEWAY_THREE_MODE_USAGE_PATH: join(root, "usage.json"),
    });
    const identity = { tenantId: "tenant-a", userId: "budget-user" };
    const userId = "tenant-a:budget-user";
    const policy = createDefaultPerUserModePolicy({ userId });
    try {
      for (let index = 0; index < policy.dailyRequestLimit; index += 1) {
        await application.threeModeUsageStore.reserve({
          userId,
          request: { ...request, userId: "body-selected-user", audit: { traceEnabled: true } },
          policy,
          estimatedCost: 0.01,
        });
      }

      const result = await executeThreeModeRequest({
        request: { ...request, userId: "body-selected-user" },
        identity,
        application,
      });
      expect(result).toMatchObject({
        success: false,
        error: {
          code: "USER_QUOTA_EXCEEDED",
          details: { userId },
        },
      });
      expect((await application.threeModeUsageStore.getSnapshot("body-selected-user")).dailyRequestCount).toBe(0);
    } finally {
      await application.threeModeUsageStore.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not permit multi-instance Gateway application to use local quota state", () => {
    const application = createGatewayApplication({ AI_GATEWAY_MULTI_INSTANCE: "true" });
    expect(application.threeModeUsageStore).toBeNull();
    return executeThreeModeRequest({
      request,
      application,
    }).then((result) => {
      expect(result).toMatchObject({
        success: false,
        error: { code: "USAGE_STORE_UNAVAILABLE", recoverable: false },
      });
    });
  });
});
