import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createDefaultPerUserModePolicy } from "./perUserModePolicy.js";
import { createThreeModeUsageStore } from "./threeModeUsageStore.js";

const request = { mode: "normal", audit: { traceEnabled: true } };

function policy(overrides = {}) {
  return {
    ...createDefaultPerUserModePolicy({ userId: "user-a" }),
    dailyRequestLimit: 1,
    monthlyRequestLimit: 2,
    dailyBudgetLimit: 1,
    monthlyBudgetLimit: 2,
    ...overrides,
  };
}

describe("Three Mode usage store", () => {
  it("persists reservations and rejects a user after the daily request limit", async () => {
    const root = await mkdtemp(join(tmpdir(), "three-mode-usage-"));
    const stateFile = join(root, "usage.json");
    try {
      const clock = () => Date.parse("2026-12-24T12:00:00.000Z");
      const store = createThreeModeUsageStore({ stateFile, clock });
      const first = await store.reserve({ userId: "user-a", request, policy: policy(), estimatedCost: 0.01 });
      expect(first.decision.reason).toBe("allowed_with_persisted_budget_tracking");
      expect(first.usage.dailyRequestCount).toBe(1);
      await expect(store.reserve({ userId: "user-a", request, policy: policy(), estimatedCost: 0.01 }))
        .rejects.toMatchObject({ code: "USER_QUOTA_EXCEEDED" });

      const restarted = createThreeModeUsageStore({ stateFile, clock });
      await expect(restarted.reserve({ userId: "user-a", request, policy: policy(), estimatedCost: 0.01 }))
        .rejects.toMatchObject({ code: "USER_QUOTA_EXCEEDED" });
      expect(JSON.parse(await readFile(stateFile, "utf8")).entries).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("uses UTC calendar windows for daily and monthly usage", async () => {
    const root = await mkdtemp(join(tmpdir(), "three-mode-usage-"));
    const stateFile = join(root, "usage.json");
    try {
      let now = Date.parse("2026-11-30T23:59:00.000Z");
      const store = createThreeModeUsageStore({ stateFile, clock: () => now });
      await store.reserve({ userId: "user-a", request, policy: policy({ dailyRequestLimit: 2, monthlyRequestLimit: 2 }), estimatedCost: 0.01 });
      now = Date.parse("2026-12-01T00:01:00.000Z");
      const snapshot = await store.getSnapshot("user-a");
      expect(snapshot.dailyRequestCount).toBe(0);
      expect(snapshot.monthlyRequestCount).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("retains only the current UTC month and persists the rollover cleanup", async () => {
    const root = await mkdtemp(join(tmpdir(), "three-mode-usage-"));
    const stateFile = join(root, "usage.json");
    try {
      let now = Date.parse("2026-11-30T23:59:00.000Z");
      const store = createThreeModeUsageStore({ stateFile, clock: () => now });
      await store.reserve({
        userId: "user-a",
        request,
        policy: policy({ dailyRequestLimit: 5, monthlyRequestLimit: 5 }),
        estimatedCost: 0.01,
      });
      now = Date.parse("2026-12-01T00:01:00.000Z");

      const rollover = await store.getSnapshot("user-a");
      expect(rollover.entries).toEqual([]);
      expect(JSON.parse(await readFile(stateFile, "utf8")).entries).toEqual([]);

      await store.reserve({
        userId: "user-a",
        request,
        policy: policy({ dailyRequestLimit: 5, monthlyRequestLimit: 5 }),
        estimatedCost: 0.02,
      });
      expect(JSON.parse(await readFile(stateFile, "utf8")).entries).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not reread a successfully loaded state file", async () => {
    const root = await mkdtemp(join(tmpdir(), "three-mode-usage-"));
    const stateFile = join(root, "usage.json");
    try {
      const clock = () => Date.parse("2026-12-24T12:00:00.000Z");
      const store = createThreeModeUsageStore({ stateFile, clock });
      await store.reserve({ userId: "user-a", request, policy: policy(), estimatedCost: 0.01 });
      const first = await store.getSnapshot("user-a");
      await writeFile(stateFile, "{broken", "utf8");
      await expect(store.getSnapshot("user-a")).resolves.toEqual(first);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails closed on corrupt persisted state", async () => {
    const root = await mkdtemp(join(tmpdir(), "three-mode-usage-"));
    const stateFile = join(root, "usage.json");
    try {
      await writeFile(stateFile, "{broken", "utf8");
      const store = createThreeModeUsageStore({ stateFile });
      await expect(store.getSnapshot("user-a")).rejects.toMatchObject({ code: "THREE_MODE_USAGE_STORE_CORRUPT" });
      await expect(store.getSnapshot("user-a")).rejects.toMatchObject({ code: "THREE_MODE_USAGE_STORE_CORRUPT" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
