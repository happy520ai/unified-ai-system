import { createHash } from "node:crypto";
import { createWorkforcePlan } from "./workforcePlanner.js";
import { EXECUTOR_MAP } from "./roleExecutors.js";

export const WORKFORCE_REAL_LOCAL_RUN_PHASE = "Phase1961A";
export const WORKFORCE_REAL_LOCAL_RUN_MODE = "real-local-workforce-run";
export const WORKFORCE_REAL_LOCAL_RUN_EVIDENCE_PATH =
  "apps/ai-gateway-service/evidence/phase1961a/workforce-real-local-run-result.json";
export const WORKFORCE_REAL_LOCAL_RUN_MARKDOWN_PATH =
  "apps/ai-gateway-service/evidence/phase1961a/workforce-real-local-run-result.md";

export async function runWorkforceRealLocal(input = {}, { planStore, planAndSave, now = () => new Date() } = {}) {
  if (!planStore || typeof planStore.save !== "function") {
    throw createRunnerError("WORKFORCE_PLAN_STORE_REQUIRED", "Workforce plan store is required for local execution.");
  }

  const startedAt = now().toISOString();
  const prepared = planAndSave ? await planAndSave(input) : null;
  const plan = prepared?.plan ?? createWorkforcePlan(input);
  const saved = prepared?.saved ?? await planStore.save(plan);
  const runId = createRunId(plan, saved.planId, startedAt);
  const taskQueue = createLocalTaskQueue(plan, runId, startedAt, plan.goal);
  const completionVerified = taskQueue.length > 0 && taskQueue.every(hasVerifiedTaskCompletion);
  const executionStatus = deriveLocalExecutionStatus(taskQueue, completionVerified);
  const verificationReason = describeVerificationOutcome(executionStatus);
  const completedAt = now().toISOString();
  const result = redactSecrets({
    phase: WORKFORCE_REAL_LOCAL_RUN_PHASE,
    mode: WORKFORCE_REAL_LOCAL_RUN_MODE,
    status: "ready",
    executionStatus,
    completionVerified,
    verificationReason,
    previewOnly: false,
    localRunExecuted: true,
    taskQueueCreated: true,
    planSaved: saved.success === true,
    runId,
    workforceId: plan.workforceId,
    planId: saved.planId,
    ...(prepared ? { hookAudit: plan.hookAudit, hookReplayed: prepared.replayed } : {}),
    goal: plan.goal,
    startedAt,
    completedAt,
    selectedRoles: plan.selectedRoles,
    selectedTemplate: plan.selectedTemplate,
    taskQueue,
    taskSummary: {
      total: taskQueue.length,
      completed: taskQueue.filter((task) => task.status === "completed").length,
      simulated: taskQueue.filter((task) => task.status === "simulated").length,
      failed: taskQueue.filter((task) => task.status === "failed").length,
      templateExecuted: taskQueue.filter((task) => task.executionMode === "template-executed").length,
      templateErrors: taskQueue.filter((task) => task.executionMode === "template-error").length,
      noExecutor: taskQueue.filter((task) => task.executionMode === "no-executor").length,
      providerBackedTasks: 0,
      projectMutationTasks: 0,
    },
    localExecutionBoundary: {
      evidenceFileWrites: false,
      allowedEvidencePaths: [],
      userProjectFileWrites: false,
      shellCommandsExecuted: false,
      codeExecution: false,
      workflowRun: false,
      externalRunnerDispatch: false,
      codexExecInvoked: false,
    },
    safety: createRealLocalSafetySummary(),
    providerCallsMade: false,
    paidApiCalled: false,
    mimoCalled: false,
    openaiCalled: false,
    claudeCalled: false,
    openrouterCalled: false,
    nvidiaCalled: false,
    secretValueExposed: false,
    rawSecretRead: false,
    authJsonRead: false,
    rawCredentialRefRead: false,
    projectFileWrites: false,
    chatRouteModified: false,
    chatGatewayExecuteModified: false,
    legacyModified: false,
    projectContextModified: false,
    deployExecuted: false,
    releaseExecuted: false,
    tagCreated: false,
    artifactUploaded: false,
    commitCreated: false,
    pushExecuted: false,
    productionReadyClaimed: false,
    publicLaunchReadyClaimed: false,
    workspaceCleanClaimed: false,
    evidencePath: null,
    markdownEvidencePath: null,
    planStore: {
      planId: saved.planId,
      status: saved.status,
      savedAt: saved.savedAt,
      mode: saved.mode,
      localJsonStore: true,
    },
    userVisibleSummary: describeLocalRunSummary(executionStatus),
  });

  return result;
}

function hasVerifiedTaskCompletion(task) {
  return task.status === "completed"
    && task.executionMode === "real"
    && task.completionVerified === true;
}

function deriveLocalExecutionStatus(taskQueue, completionVerified) {
  if (completionVerified) return "completed";
  if (taskQueue.some((task) => task.executionMode === "template-error")) return "failed";
  if (taskQueue.length === 0 || taskQueue.some((task) => task.executionMode === "no-executor")) return "unavailable";
  return "simulated";
}

function describeVerificationOutcome(executionStatus) {
  if (executionStatus === "completed") {
    return "Every required task completed real execution and has positive verification evidence.";
  }
  if (executionStatus === "failed") {
    return "At least one deterministic template executor failed; task completion was not verified.";
  }
  if (executionStatus === "unavailable") {
    return "A required task has no executor, or no tasks were available; task completion was not verified.";
  }
  return "Task output was generated by deterministic templates and remains simulated, not verified real execution.";
}

function describeLocalRunSummary(executionStatus) {
  const outcome = executionStatus === "failed"
    ? "至少一个模板执行器失败，任务未验证完成"
    : executionStatus === "unavailable"
      ? "至少一项任务没有可用执行器（或没有任务），任务未验证完成"
      : executionStatus === "completed"
        ? "所有必需任务均有真实执行和正向验证证据"
        : "角色输出仅为确定性模板模拟，未验证为真实任务完成";
  return `Workforce 已在本地生成并保存计划；${outcome}；没有调用 Provider、读取密钥、部署、提交或推送。`;
}

export function createRealLocalSafetySummary() {
  return {
    previewOnly: false,
    realLocalRun: true,
    localTaskOrchestration: true,
    taskQueuePersistence: true,
    realLlmCalls: false,
    providerCallsMade: false,
    paidApiCalled: false,
    agentConcurrency: false,
    codeExecution: false,
    projectFileWrites: false,
    workflowRun: false,
    externalRunnerDispatch: false,
    codexExecInvoked: false,
    secretValueExposed: false,
    rawSecretRead: false,
    authJsonRead: false,
    deployExecuted: false,
    releaseExecuted: false,
    commitCreated: false,
    pushExecuted: false,
  };
}

function createLocalTaskQueue(plan, runId, timestamp, goal) {
  const tasks = Array.isArray(plan.taskBreakdown) && plan.taskBreakdown.length ? plan.taskBreakdown : [];
  const priorOutputs = {};

  return tasks.map((task, index) => {
    const runTaskId = `${runId}_task_${String(index + 1).padStart(2, "0")}`;
    const roleId = task.roleId;
    const executorFn = roleId ? EXECUTOR_MAP[roleId] : null;

    let output;
    let executionMode = "template";

    if (executorFn) {
      try {
        const result = executorFn(goal || plan.goal, { priorOutputs: { ...priorOutputs } });
        priorOutputs[roleId] = result;
        output = JSON.stringify(result, null, 2).slice(0, 8000);
        executionMode = "template-executed";
      } catch (err) {
        output = `Role executor for "${roleId}" failed: ${err instanceof Error ? err.message : "unknown error"}. Task recorded with fallback output.`;
        executionMode = "template-error";
      }
    } else {
      output = `No executor registered for roleId "${roleId || "unknown"}". Task recorded as orchestration log entry.`;
      executionMode = "no-executor";
    }

    const status = executionMode === "template-error"
      ? "failed"
      : executionMode === "no-executor"
        ? "skipped"
        : "simulated";

    return {
      runTaskId,
      sourceTaskId: task.taskId,
      roleId: task.roleId,
      role: task.role,
      title: task.title,
      description: task.description,
      status,
      localExecution: true,
      executionMode,
      completedAt: null,
      recordedAt: timestamp,
      completionVerified: false,
      providerCallsMade: false,
      codeExecution: false,
      projectFileWrites: false,
      output,
    };
  });
}

function createRunId(plan, planId, startedAt) {
  const hash = createHash("sha256")
    .update([plan.workforceId, planId, plan.goal, startedAt].filter(Boolean).join("|"))
    .digest("hex")
    .slice(0, 12);
  return `wfr_${hash}`;
}

function redactSecrets(value) {
  if (typeof value === "string") {
    return value
      .replace(/AIza[0-9A-Za-z_-]{12,}/g, "AIza****redacted")
      .replace(/sk-[0-9A-Za-z_-]{8,}/g, "sk-****redacted")
      .replace(/nvapi-[0-9A-Za-z_-]{8,}/g, "nvapi-****redacted")
      .replace(/(api[_-]?key|token|secret|password)\s*[:=]\s*["']?[^"'\s]+/gi, "$1=****redacted");
  }

  if (Array.isArray(value)) {
    return value.map(redactSecrets);
  }

  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactSecrets(item)]));
  }

  return value;
}

function createRunnerError(code, message) {
  const error = new Error(message);
  error.code = code;
  error.category = "validation";
  return error;
}
