import test from "node:test";
import assert from "node:assert/strict";
import {
  comparePostgresIntegrationSuites,
  inspectPostgresIntegrationManifest,
} from "./check-postgres-integration-manifest.mjs";

const suites = [
  "apps/ai-gateway-service/src/agent-governance/postgresAgentRegistry.postgres.integration.test.ts",
  "apps/ai-gateway-service/src/http/idempotencyCoordinator.postgres.integration.test.ts",
];
const runScript = `pnpm exec vitest run --maxWorkers=1\n${suites.join("\n")}`;
const connectionString = "postgresql://gateway_test:gateway_test_password@127.0.0.1:5432/gateway_test";

test("the checked-in PostgreSQL integration manifest covers every source suite", () => {
  const report = inspectPostgresIntegrationManifest();
  assert.deepEqual(report.issues, []);
  assert.ok(report.sourceSuiteCount > 0);
  assert.equal(report.manifestEntryCount, report.sourceSuiteCount);
  assert.equal(report.commandValid, true);
  assert.equal(report.connectionConfigured, true);
  assert.equal(report.singleWorkerConfigured, true);
  assert.equal(report.databaseConnectionAttempted, false);
});

test("an omitted source suite is reported instead of counted as covered", () => {
  const report = comparePostgresIntegrationSuites(
    suites,
    `pnpm exec vitest run --maxWorkers=1\n${suites[0]}`,
    connectionString,
    "1",
  );
  assert.deepEqual(report.missing, [suites[1]]);
  assert.deepEqual(report.issues, [{ code: "suite_missing_from_ci", paths: [suites[1]] }]);
});

test("unknown and duplicate manifest entries are rejected", () => {
  const unknown = "apps/ai-gateway-service/src/unknown/missing.postgres.integration.test.ts";
  const report = comparePostgresIntegrationSuites(
    suites,
    `pnpm exec vitest run --maxWorkers=1\n${suites[0]}\n${suites[0]}\n${unknown}`,
    connectionString,
    "1",
  );
  assert.deepEqual(report.extra, [unknown]);
  assert.deepEqual(report.duplicates, [suites[0]]);
  assert.deepEqual(report.issues, [
    { code: "suite_missing_from_ci", paths: [suites[1]] },
    { code: "suite_missing_from_source", paths: [unknown] },
    { code: "suite_duplicated_in_ci", paths: [suites[0]] },
  ]);
});

test("a wrong runner or absent database URL is rejected", () => {
  const report = comparePostgresIntegrationSuites(suites, `pnpm exec vitest watch --maxWorkers=1 ${suites.join(" ")}`, " ", "1");
  assert.equal(report.commandValid, false);
  assert.equal(report.connectionConfigured, false);
  assert.deepEqual(report.issues, [
    { code: "suite_missing_from_ci", paths: suites },
    { code: "vitest_command_missing" },
    { code: "postgres_test_url_not_configured" },
  ]);
});

test("suite paths printed by a shell command do not count as executed suites", () => {
  const report = comparePostgresIntegrationSuites(
    suites,
    `pnpm exec vitest run --maxWorkers=1 ${suites[0]} && echo ${suites[1]}`,
    connectionString,
    "1",
  );
  assert.deepEqual(report.missing, []);
  assert.deepEqual(report.unexpectedArguments, ["&&", "echo"]);
  assert.deepEqual(report.issues, [{ code: "unexpected_vitest_argument", arguments: ["&&", "echo"] }]);
});
