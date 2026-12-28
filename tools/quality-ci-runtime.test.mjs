import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, mkdir, copyFile, writeFile, readFile, rm, realpath } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { runNodeScript, commandArtifact, writeCommandArtifact } from "./run-quality-ci-gate.mjs";

async function fixture(t) {
  const parent = await realpath(tmpdir()), root = await mkdtemp(join(parent, "quality-ci-command-"));
  t.after(async () => {
    assert.equal(dirname(resolve(root)), parent);
    assert.equal(await realpath(root), root);
    await rm(root, { recursive: true, force: false });
  });
  return async (name, content) => { const path = join(root, name); await writeFile(path, content); return path; };
}

async function runQualityGateWithVerification(t, verificationOutput, extraArgs = []) {
  const file = await fixture(t), anchor = await file("anchor", "fixture");
  const root = dirname(anchor), tools = join(root, "tools");
  await mkdir(tools);
  const source = dirname(fileURLToPath(import.meta.url));
  for (const name of ["run-quality-ci-gate.mjs", "quality-command-budgets.mjs"]) {
    await copyFile(join(source, name), join(tools, name));
  }
  await writeFile(
    join(tools, "quality-scorecard.mjs"),
    "process.stdout.write(JSON.stringify({pass:true,score:165,maxScore:165,percent:100}));",
  );
  await writeFile(
    join(tools, "circuit-recovery-drill.mjs"),
    "process.stdout.write(JSON.stringify({status:'recovered',recommendation:'none'}));",
  );
  await writeFile(
    join(tools, "verify-ci-quality-artifacts.mjs"),
    `process.stdout.write(${JSON.stringify(JSON.stringify(verificationOutput))});`,
  );
  const env = Object.fromEntries(["PATH", "SystemRoot", "WINDIR", "ComSpec", "PATHEXT", "TEMP", "TMP"]
    .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
  const result = spawnSync(process.execPath, [join(tools, "run-quality-ci-gate.mjs"), "--json", ...extraArgs], {
    cwd: root, env, encoding: "utf8", windowsHide: true, timeout: 10000,
  });
  return { result, summary: JSON.parse(result.stdout) };
}

test("a successful JSON child and a complete failed report keep their actual verdicts", async t => {
  const file = await fixture(t), report = { score: 164, maxScore: 165, pass: false, checks: [{ name: "fixture", ok: false }] };
  const success = await file("success.mjs", "process.stdout.write(JSON.stringify({score:165,pass:true}));");
  const successful = runNodeScript(success, [], 5000);
  assert.equal(successful.ok, true); assert.equal(successful.status, 0);
  assert.deepEqual(commandArtifact(successful, "quality-scorecard"), { score: 165, pass: true });
  const failed = await file("failed.mjs", `process.stdout.write(${JSON.stringify(JSON.stringify(report))}); process.exitCode=1;`);
  const rejected = runNodeScript(failed, [], 5000);
  assert.equal(rejected.ok, false); assert.equal(rejected.status, 1);
  assert.deepEqual(commandArtifact(rejected, "quality-scorecard"), report);
});

test("a timed-out child replaces a prior successful artifact with a structured unavailable result", async t => {
  const file = await fixture(t);
  const slow = await file("slow.mjs", "setTimeout(() => process.stdout.write(JSON.stringify({score:165,pass:true})), 30000);");
  const output = await file("quality-scorecard.json", JSON.stringify({ score: 165, pass: true }));
  const timedOut = runNodeScript(slow, [], 100);
  assert.equal(timedOut.ok, false); assert.equal(timedOut.status, null);
  assert.equal(timedOut.timedOut, true); assert.equal(timedOut.errorCode, "ETIMEDOUT");
  writeCommandArtifact(output, timedOut, "quality-scorecard");
  const saved = JSON.parse(await readFile(output, "utf8"));
  assert.equal(saved.pass, false); assert.equal(saved.ok, false); assert.equal(saved.score, null);
  assert.equal(saved.issueCodes[0].code, "quality_command_timeout");
  assert.equal(saved.execution.timeoutMs, 100); assert.equal(saved.observedReport, null);
});

test("empty, partial, primitive and stderr-only JSON cannot masquerade as a successful command result", async t => {
  const file = await fixture(t);
  const cases = ["", "process.stdout.write('{');", "process.stdout.write('165');",
    "process.stderr.write(JSON.stringify({score:165,pass:true}));"];
  for (let i = 0; i < cases.length; i++) {
    const path = await file(`invalid-${i}.mjs`, cases[i]);
    const result = runNodeScript(path, [], 5000);
    assert.equal(result.status, 0); assert.equal(result.ok, false); assert.equal(result.parsedOutput, null);
    const artifact = commandArtifact(result, "quality-scorecard");
    assert.equal(artifact.pass, false); assert.equal(artifact.score, null);
    assert.equal(artifact.issueCodes[0].code, "quality_command_output_invalid");
  }
});

test("a printed result followed by execution failure stays observed data rather than certified completion", () => {
  const printed = { score: 165, pass: true };
  for (const interruption of [{ status: null, signal: "SIGTERM", errorCode: "ETIMEDOUT", timedOut: true },
    { status: null, signal: "SIGTERM", errorCode: "ENOBUFS", timedOut: false },
    { status: null, signal: "SIGTERM", errorCode: null, timedOut: false },
    { status: null, signal: null, errorCode: null, timedOut: false }]) {
    const artifact = commandArtifact({ ...interruption, timeoutMs: 100, rawStdout: JSON.stringify(printed) }, "quality-scorecard");
    assert.equal(artifact.pass, false); assert.equal(artifact.score, null);
    assert.deepEqual(artifact.observedReport, printed); assert.equal(artifact.execution.errorCode, interruption.errorCode);
  }
});

test("a real nonzero child cannot publish success-looking JSON as a successful artifact", async t => {
  const file = await fixture(t), printed = { score: 165, pass: true };
  const path = await file("contradiction.mjs", `process.stdout.write(${JSON.stringify(JSON.stringify(printed))}); process.exitCode=2;`);
  const result = runNodeScript(path, [], 5000);
  assert.equal(result.status, 2); assert.equal(result.ok, false);
  const artifact = commandArtifact(result, "quality-scorecard");
  assert.equal(artifact.pass, false); assert.equal(artifact.score, null);
  assert.equal(artifact.issueCodes[0].code, "quality_command_failed");
  assert.deepEqual(artifact.observedReport, printed);
});

test("the actual CI wrapper fails malformed scoring and publishes parseable failure evidence", async t => {
  const file = await fixture(t), anchor = await file("anchor", "fixture");
  const root = dirname(anchor), tools = join(root, "tools"); await mkdir(tools);
  const source = dirname(fileURLToPath(import.meta.url));
  for (const name of ["run-quality-ci-gate.mjs", "quality-command-budgets.mjs"]) {
    await copyFile(join(source, name), join(tools, name));
  }
  await writeFile(join(tools, "quality-scorecard.mjs"), "process.stdout.write('{');");
  await writeFile(join(tools, "circuit-recovery-drill.mjs"), "process.stdout.write(JSON.stringify({status:'recovered'}));");
  await writeFile(join(tools, "verify-ci-quality-artifacts.mjs"), "process.stdout.write(JSON.stringify({ok:true,checks:{}}));");
  const env = Object.fromEntries(["PATH", "SystemRoot", "WINDIR", "ComSpec", "PATHEXT", "TEMP", "TMP"]
    .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
  const result = spawnSync(process.execPath, [join(tools, "run-quality-ci-gate.mjs"), "--json"], {
    cwd: root, env, encoding: "utf8", windowsHide: true, timeout: 10000,
  });
  assert.equal(result.error, undefined); assert.equal(result.status, 1);
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.ok, false); assert.equal(summary.quality.ok, false); assert.equal(summary.quality.parsed, false);
  assert.equal(summary.drill.ok, true); assert.equal(summary.verification.ok, true);
  const artifact = JSON.parse(await readFile(join(root, ".tmp/quality-scorecard.json"), "utf8"));
  assert.equal(artifact.score, null); assert.equal(artifact.pass, false);
  assert.equal(artifact.issueCodes[0].code, "quality_command_output_invalid");
});

test("the CI gate reads the verifier's actual top-level trendConsistency payload", async t => {
  const checksRequired = [
    "trendDigestHealth",
    "trendSummaryGuardrails",
    "trendDigestCheckConsistency",
  ];
  const passingStatuses = {
    trendDigestHealth: "ok",
    trendSummaryGuardrails: "ok",
    trendDigestCheckConsistency: "consistent",
  };
  const trendConsistency = {
    checks: Object.fromEntries(checksRequired.map(key => [key, { status: passingStatuses[key], ok: true }])),
    issueCodes: [],
    issueCodeSummary: { total: 0, high: 0, medium: 0, low: 0, info: 0, unknown: 0, blocking: false },
    checksRequired,
  };
  const verificationOutput = {
    ok: true,
    issueCodes: [],
    issueCodeSummary: { total: 0, high: 0, medium: 0, low: 0, info: 0, unknown: 0, blocking: false },
    artifacts: { quality: { path: ".tmp/quality-scorecard.json", valid: true } },
    incidentBundle: { jsonPath: ".tmp/quality-trend-incident-bundle.json", valid: true },
    checks: { qualityScore: 165, qualityMaxScore: 165, requiredScoreMet: true },
    trendConsistency,
    issues: [],
    executedAtUtc: "2026-12-27T00:00:00.000Z",
  };

  const { result, summary } = await runQualityGateWithVerification(t, verificationOutput);
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0);
  assert.equal(summary.ok, true);
  assert.equal(summary.trendConsistency.status, "pass");
  assert.equal(summary.trendConsistency.ok, true);
  assert.deepEqual(summary.trendConsistency.checksRequired, checksRequired);
  assert.deepEqual(summary.trendConsistency.checks, trendConsistency.checks);
});

test("the CI gate allows a complete not-collected baseline only before trend health is required", async t => {
  const checksRequired = [
    "trendDigestHealth",
    "trendSummaryGuardrails",
    "trendDigestCheckConsistency",
  ];
  const checks = Object.fromEntries(checksRequired.map(key => [key, { status: "not_collected", ok: true }]));
  const verificationOutput = { ok: true, trendConsistency: { checks, checksRequired, issueCodes: [] } };

  const { result, summary } = await runQualityGateWithVerification(t, verificationOutput);
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0);
  assert.equal(summary.ok, true);
  assert.equal(summary.trendConsistency.status, "degraded");
  assert.equal(summary.trendConsistency.ok, true);
  assert.equal(summary.trendConsistency.hasNotCollected, true);
  assert.ok(summary.issueCodes.some(issue => issue.code === "quality_trend_consistency_degraded"));
});

test("the CI gate rejects a not-collected baseline when trend health is required", async t => {
  const checksRequired = [
    "trendDigestHealth",
    "trendSummaryGuardrails",
    "trendDigestCheckConsistency",
  ];
  const checks = Object.fromEntries(checksRequired.map(key => [key, { status: "not_collected", ok: true }]));
  const { result, summary } = await runQualityGateWithVerification(t, {
    ok: true,
    trendConsistency: { checks, checksRequired, issueCodes: [] },
  }, ["--require-trend-health"]);
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1);
  assert.equal(summary.ok, false);
  assert.equal(summary.trendConsistency.status, "fail");
  assert.equal(summary.trendConsistency.ok, false);
});

test("the CI gate fails if the verifier omits trendConsistency", async t => {
  const { result, summary } = await runQualityGateWithVerification(t, { ok: true, checks: {} });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1);
  assert.equal(summary.ok, false);
  assert.equal(summary.trendConsistency.status, "missing");
  assert.equal(summary.trendConsistency.ok, false);
  assert.equal(summary.trendConsistency.hasMissingRequired, true);
  assert.ok(summary.issueCodes.some(issue => issue.code === "quality_trend_consistency_missing"));
});

test("the CI gate fails if any required trend consistency check is not passing", async t => {
  const checksRequired = [
    "trendDigestHealth",
    "trendSummaryGuardrails",
    "trendDigestCheckConsistency",
  ];
  for (const failingCheck of [
    { status: "fail", ok: false },
    { status: "not_collected", ok: true },
    { status: "unknown", ok: true },
    { status: "ok", ok: false },
  ]) {
    const passingStatuses = {
      trendDigestHealth: "ok",
      trendSummaryGuardrails: "ok",
      trendDigestCheckConsistency: "consistent",
    };
    const checks = Object.fromEntries(checksRequired.map(key => [key, { status: passingStatuses[key], ok: true }]));
    checks.trendSummaryGuardrails = failingCheck;
    const { result, summary } = await runQualityGateWithVerification(t, {
      ok: true,
      trendConsistency: { checks, checksRequired, issueCodes: [] },
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1);
    assert.equal(summary.ok, false);
    assert.equal(summary.trendConsistency.status, "fail");
    assert.equal(summary.trendConsistency.ok, false);
    assert.ok(summary.issueCodes.some(issue => issue.code === "quality_trend_consistency_failed"));
  }
});

test("the CI gate rejects a required trend check missing from the verifier payload", async t => {
  const checksRequired = [
    "trendDigestHealth",
    "trendSummaryGuardrails",
    "trendDigestCheckConsistency",
  ];
  const passingStatuses = {
    trendDigestHealth: "ok",
    trendSummaryGuardrails: "ok",
    trendDigestCheckConsistency: "consistent",
  };
  const checks = Object.fromEntries(checksRequired.slice(1).map(key => [key, { status: passingStatuses[key], ok: true }]));
  const { result, summary } = await runQualityGateWithVerification(t, {
    ok: true,
    trendConsistency: { checks, checksRequired, issueCodes: [] },
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1);
  assert.equal(summary.ok, false);
  assert.equal(summary.trendConsistency.status, "missing");
  assert.equal(summary.trendConsistency.hasMissingRequired, true);
});

test("the CI quality evidence assertion is piped through tee with pipefail enabled", t => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const workflow = readFileSync(join(repoRoot, ".github/workflows/ci.yml"), "utf8");
  const stepStart = workflow.indexOf("      - name: Assert required quality evidence artifacts");
  assert.notEqual(stepStart, -1);
  const nextStep = workflow.indexOf("\n      - name:", stepStart + 1);
  const step = workflow.slice(stepStart, nextStep === -1 ? undefined : nextStep);
  assert.match(step, /set -o pipefail/u);
  assert.match(step, /assert-quality-evidence-artifacts\.mjs/u);
  assert.match(step, /\| tee \.tmp\/quality-evidence-artifacts\.json/u);

  const bash = spawnSync("bash", ["--version"], { encoding: "utf8", windowsHide: true });
  if (bash.error) return t.skip("bash is unavailable for the CI pipeline reproduction");
  const missingArtifact = `.tmp/quality-evidence-pipefail-${process.pid}-${Date.now()}.json`;
  const command = `node tools/assert-quality-evidence-artifacts.mjs --required-artifact ${missingArtifact} --json | tee /dev/null`;
  const result = spawnSync("bash", ["-o", "pipefail", "-c", command], {
    cwd: repoRoot,
    encoding: "utf8",
    windowsHide: true,
    timeout: 10_000,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /"ok": false/u);
});
