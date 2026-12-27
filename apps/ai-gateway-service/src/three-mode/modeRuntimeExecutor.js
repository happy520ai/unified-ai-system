import { createModeGovernanceGate } from "./modeGovernanceGate.js";
import { executeGodMode } from "./godModeExecutor.js";
import { executeNormalMode } from "./normalModeExecutor.js";
import { executeTianshuMode } from "./tianshuModeExecutor.js";
import { completeAuditTrace, createThreeModeAuditTrace, addAuditStep } from "./threeModeAuditTrace.js";
import { createThreeModeErrorEnvelope, createThreeModeSuccessEnvelope } from "./threeModeResponseEnvelope.js";
import { THREE_MODE_ERROR_CODES, ThreeModeRuntimeError } from "./threeModeErrors.js";
import { createDefaultPerUserModePolicy } from "../governance/perUserModePolicy.js";
import { MODE_POLICY_ERROR_CODES } from "../governance/modePolicyErrors.js";

export async function executeThreeModeRequest({ request, identity, application, gatewayService } = {}) {
  const startedAt = Date.now();
  const executionApplication = gatewayService
    ? { ...application, gatewayService }
    : application;
  const mode = normalizeMode(request?.mode);
  const requestId = String(request?.requestId || `phase328a-${Date.now()}`);
  const auditTrace = createThreeModeAuditTrace({ requestId, mode });
  try {
    const gate = createModeGovernanceGate({ application: executionApplication });
    gate.assertNoSecretValue(request);
    gate.assertModeEnabled(mode);
    validateRequest(request, mode);
    const policyDecision = await evaluateModePolicy({ ...request, mode, requestId }, identity, executionApplication);
    addAuditStep(auditTrace, { step: "mode_policy_checked", status: policyDecision.allowed ? "allowed" : "blocked" });
    addAuditStep(auditTrace, { step: "request_validated", status: "done" });
    let result;
    if (mode === "normal") result = await executeNormalMode({ request, application: executionApplication, gate, auditTrace });
    if (mode === "god") result = await executeGodMode({ request, application: executionApplication, gate, auditTrace });
    if (mode === "tianshu") result = await executeTianshuMode({ request, application: executionApplication, gate, auditTrace });
    if (result?.success !== true && result?.partialSuccess !== true) {
      throw new ThreeModeRuntimeError(
        THREE_MODE_ERROR_CODES.THREE_MODE_RUNTIME_ERROR,
        "Three Mode executor did not produce a verified final answer.",
        {
          mode,
          providerCallsMade: result?.auditTrace?.providerCallsMade === true,
          providerResultCode: result?.providerResult?.code ?? null,
        },
      );
    }
    const finalTrace = completeAuditTrace({
      ...result.auditTrace,
      policyDecision,
      estimatedCost: policyDecision.estimatedCost,
      budgetStatus: policyDecision.budgetStatus,
      quotaStatus: policyDecision.remainingQuota,
    }, startedAt);
    return createThreeModeSuccessEnvelope({
      startedAt,
      code: result.partialSuccess ? "PARTIAL_SUCCESS" : "OK",
      message: result.partialSuccess ? "Three Mode runtime completed with explicit fallback." : "Three Mode runtime completed.",
      data: {
        requestId,
        mode,
        finalAnswer: result.finalAnswer,
        selectedModel: slimModel(result.selectedModel),
        participantModels: (result.participantModels ?? []).map(slimModel),
        modelContributions: result.modelContributions ?? [],
        disagreements: result.disagreements ?? [],
        plannerDecision: result.plannerDecision,
        supervisorDecision: result.supervisorDecision,
        confidenceSummary: result.confidenceSummary,
        uncertainty: result.uncertainty,
        fallbackUsed: finalTrace.fallbackUsed === true,
        auditTrace: finalTrace,
      },
    });
  } catch (error) {
    return createThreeModeErrorEnvelope({ error, startedAt });
  }
}

async function evaluateModePolicy(request, identity, application) {
  const policy = createDefaultPerUserModePolicy({ userId: resolveUsageUserId(identity) });
  const estimatedCost = estimateRequestCost(request);
  const usageStore = application?.threeModeUsageStore;
  if (!usageStore || typeof usageStore.reserve !== "function") {
    throw new ThreeModeRuntimeError(
      THREE_MODE_ERROR_CODES.USAGE_STORE_UNAVAILABLE,
      "Three Mode usage accounting is unavailable; the request was not executed.",
      { userId: policy.userId },
      false,
    );
  }
  try {
    const reservation = await usageStore.reserve({
      userId: policy.userId,
      policy,
      request: {
        ...request,
        audit: {
          traceEnabled: true,
          ...(request?.audit || {}),
        },
      },
      estimatedCost,
    });
    return reservation.decision;
  } catch (error) {
    if (error?.name === "ModePolicyError"
      || Object.values(MODE_POLICY_ERROR_CODES).includes(error?.code)) {
      throw new ThreeModeRuntimeError(error.code, error.message, error.details ?? {});
    }
    if (error instanceof ThreeModeRuntimeError) throw error;
    throw new ThreeModeRuntimeError(
      error?.code === "THREE_MODE_USAGE_STORE_CORRUPT"
        ? THREE_MODE_ERROR_CODES.USAGE_STORE_CORRUPT
        : THREE_MODE_ERROR_CODES.USAGE_STORE_UNAVAILABLE,
      "Three Mode usage accounting could not reserve the request.",
      { userId: policy.userId },
      false,
    );
  }
}

function resolveUsageUserId(identity) {
  const tenantId = typeof identity?.tenantId === "string" ? identity.tenantId.trim() : "";
  const userId = typeof identity?.userId === "string" ? identity.userId.trim() : "";
  const keyFingerprint = typeof identity?.apiKeyFingerprint === "string"
    ? identity.apiKeyFingerprint.trim()
    : "";
  if (userId) return tenantId ? `${tenantId}:${userId}` : userId;
  if (keyFingerprint) return tenantId ? `${tenantId}:virtual-key:${keyFingerprint}` : `virtual-key:${keyFingerprint}`;
  return "anonymous";
}

function estimateRequestCost(request) {
  const mode = normalizeMode(request?.mode);
  const participantCount = Array.isArray(request?.modelSelection?.participantModelIds) ? request.modelSelection.participantModelIds.length : 0;
  if (mode === "god") return Math.max(2, participantCount || 2) * 0.01 + 0.01;
  if (mode === "tianshu") return request?.executionPolicy?.allowGodEscalation ? 0.03 : 0.01;
  return 0.01;
}

function normalizeMode(mode) {
  const normalized = String(mode ?? "normal").trim().toLowerCase();
  if (normalized === "god_mode") return "god";
  if (normalized === "tianshu_mode") return "tianshu";
  return normalized;
}

function validateRequest(request, mode) {
  const input = String(request?.input?.content ?? request?.input ?? "").trim();
  if (!input) {
    throw new ThreeModeRuntimeError(THREE_MODE_ERROR_CODES.VALIDATION_ERROR, "input.content is required.");
  }
  if (mode === "normal") {
    const selectedModelId = String(request?.modelSelection?.selectedModelId ?? request?.selectedModelId ?? "").trim();
    if (!selectedModelId) throw new ThreeModeRuntimeError(THREE_MODE_ERROR_CODES.VALIDATION_ERROR, "Normal Mode requires selectedModelId.");
  }
}

function slimModel(model) {
  if (!model) return null;
  return {
    providerId: model.providerId,
    modelId: model.modelId,
    verificationStatus: model.verificationStatus,
    selectable: model.selectable === true,
    evidenceId: model.evidenceId ?? null,
    capabilityBucket: model.capabilityBucket ?? null,
  };
}
