import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { evaluateQuotaBudgetGate } from "./quotaBudgetGate.js";

const STATE_VERSION = 1;

/**
 * Durable per-user reservation ledger for Three Mode requests.
 * A reservation is recorded before provider work starts so concurrent requests
 * cannot pass the same quota window and failed provider calls still consume the
 * admitted request budget.
 */
export function createThreeModeUsageStore({ stateFile = null, clock = () => Date.now() } = {}) {
  const absoluteStateFile = stateFile ? resolve(String(stateFile)) : null;
  let state = { version: STATE_VERSION, entries: [] };
  let loaded = false;
  let loadFailure = null;
  let writeFailure = null;
  let lock = Promise.resolve();

  async function withLock(operation) {
    const run = lock.then(operation, operation);
    lock = run.catch(() => undefined);
    return run;
  }

  async function loadState() {
    if (loadFailure) throw loadFailure;
    if (loaded) return state;
    if (!absoluteStateFile) {
      loaded = true;
      return state;
    }
    let parsed;
    try {
      parsed = JSON.parse(await readFile(absoluteStateFile, "utf8"));
    } catch (error) {
      if (error?.code === "ENOENT") {
        loaded = true;
        return state;
      }
      loadFailure = usageStoreError("THREE_MODE_USAGE_STORE_CORRUPT", "Three Mode usage state could not be read.", error);
      throw loadFailure;
    }
    if (!parsed || parsed.version !== STATE_VERSION || !Array.isArray(parsed.entries)
      || parsed.entries.some((entry) => !isUsageEntry(entry))) {
      loadFailure = usageStoreError("THREE_MODE_USAGE_STORE_CORRUPT", "Three Mode usage state has an unsupported shape.");
      throw loadFailure;
    }
    state = {
      version: STATE_VERSION,
      entries: parsed.entries,
    };
    loaded = true;
    return state;
  }

  async function persist() {
    if (writeFailure) throw writeFailure;
    if (!absoluteStateFile) return;
    await mkdir(dirname(absoluteStateFile), { recursive: true });
    const temporaryPath = `${absoluteStateFile}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
      await rename(temporaryPath, absoluteStateFile);
    } catch (error) {
      try {
        await unlink(temporaryPath);
      } catch (cleanupError) {
        if (cleanupError?.code !== "ENOENT") error.cleanupError = cleanupError;
      }
      writeFailure = usageStoreError("THREE_MODE_USAGE_STORE_WRITE_FAILED", "Three Mode usage state could not be persisted.", error);
      throw writeFailure;
    }
  }

  return Object.freeze({
    async reserve({ userId = "anonymous", request, policy, estimatedCost = 0 } = {}) {
      return withLock(async () => {
        await loadState();
        const now = Number(clock());
        pruneEntries(state, now);
        const usage = summarizeUsage(state.entries, String(userId), now);
        let decision;
        try {
          decision = evaluateQuotaBudgetGate({ policy, request, usage, estimatedCost });
        } catch (error) {
          throw error;
        }
        state.entries.push({
          userId: String(userId),
          requestId: typeof request?.requestId === "string" ? request.requestId : null,
          mode: typeof request?.mode === "string" ? request.mode : "normal",
          estimatedCost: round(estimatedCost),
          recordedAt: new Date(now).toISOString(),
        });
        await persist();
        return {
          decision: {
            ...decision,
            reason: "allowed_with_persisted_budget_tracking",
          },
          usage: summarizeUsage(state.entries, String(userId), now),
        };
      });
    },

    async getSnapshot(userId = "anonymous") {
      return withLock(async () => {
        await loadState();
        const now = Number(clock());
        if (pruneEntries(state, now)) await persist();
        return summarizeUsage(state.entries, String(userId), now);
      });
    },

    async close() {},
  });
}

function pruneEntries(currentState, now) {
  const dayStart = new Date(now);
  dayStart.setUTCHours(0, 0, 0, 0);
  const monthStart = Date.UTC(dayStart.getUTCFullYear(), dayStart.getUTCMonth(), 1);
  const retained = currentState.entries.filter((entry) => Date.parse(entry.recordedAt) >= monthStart);
  if (retained.length === currentState.entries.length) return false;
  currentState.entries = retained;
  return true;
}

function summarizeUsage(entries, userId, now) {
  const dayStart = new Date(now);
  dayStart.setUTCHours(0, 0, 0, 0);
  const monthStart = new Date(Date.UTC(dayStart.getUTCFullYear(), dayStart.getUTCMonth(), 1));
  const visible = entries.filter((entry) => entry.userId === userId);
  const daily = visible.filter((entry) => Date.parse(entry.recordedAt) >= dayStart.getTime());
  const monthly = visible.filter((entry) => Date.parse(entry.recordedAt) >= monthStart.getTime());
  return {
    userId,
    entries: visible,
    dailyRequestCount: daily.length,
    monthlyRequestCount: monthly.length,
    dailyEstimatedCost: round(daily.reduce((sum, entry) => sum + entry.estimatedCost, 0)),
    monthlyEstimatedCost: round(monthly.reduce((sum, entry) => sum + entry.estimatedCost, 0)),
  };
}

function isUsageEntry(value) {
  return Boolean(value)
    && typeof value === "object"
    && typeof value.userId === "string"
    && typeof value.recordedAt === "string"
    && Number.isFinite(Date.parse(value.recordedAt))
    && Number.isFinite(Number(value.estimatedCost))
    && Number(value.estimatedCost) >= 0;
}

function round(value) {
  return Math.round(Number(value || 0) * 100000) / 100000;
}

function usageStoreError(code, message, cause) {
  const error = new Error(message, cause ? { cause } : undefined);
  error.code = code;
  error.category = "persistence";
  error.statusCode = 503;
  return error;
}
