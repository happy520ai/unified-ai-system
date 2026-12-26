import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sourceRoot = join(repoRoot, "apps", "ai-gateway-service", "src");
const workflowPath = join(repoRoot, ".github", "workflows", "ci.yml");
const { parse } = createRequire(new URL("../apps/ai-gateway-service/package.json", import.meta.url))("yaml");
const integrationStepName = "PostgreSQL distributed state integration";

export function collectIntegrationTests(directory, relativeDirectory = "") {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const relativePath = join(relativeDirectory, entry.name).replaceAll("\\", "/");
    const absolutePath = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectIntegrationTests(absolutePath, relativePath));
    } else if (entry.isFile() && /\.postgres\.integration\.test\.ts$/.test(entry.name)) {
      files.push(`apps/ai-gateway-service/src/${relativePath}`);
    }
  }
  return files.sort();
}

export function comparePostgresIntegrationSuites(sourceSuites, runScript, connectionString, maxWorkers) {
  const tokens = runScript.trim().split(/\s+/).filter(Boolean);
  const commandValid = tokens.slice(0, 4).join(" ") === "pnpm exec vitest run";
  const hasSingleWorkerFlag = tokens.includes("--maxWorkers=1");
  const suiteArguments = commandValid ? tokens.slice(4).filter((argument) => argument !== "--maxWorkers=1") : [];
  const suitePattern = /^apps\/ai-gateway-service\/src\/.+\.postgres\.integration\.test\.ts$/;
  const manifestSuites = suiteArguments.filter((argument) => suitePattern.test(argument)).sort();
  const unexpectedArguments = suiteArguments.filter((argument) => !suitePattern.test(argument));
  const sourceSet = new Set(sourceSuites);
  const manifestSet = new Set(manifestSuites);
  const missing = sourceSuites.filter((path) => !manifestSet.has(path));
  const extra = manifestSuites.filter((path) => !sourceSet.has(path));
  const duplicates = manifestSuites.filter((path, index) => manifestSuites.indexOf(path) !== index);
  const connectionConfigured = typeof connectionString === "string" && connectionString.trim().length > 0;
  const singleWorkerConfigured = maxWorkers === "1";
  const issues = [];

  if (missing.length > 0) issues.push({ code: "suite_missing_from_ci", paths: missing });
  if (extra.length > 0) issues.push({ code: "suite_missing_from_source", paths: extra });
  if (duplicates.length > 0) issues.push({ code: "suite_duplicated_in_ci", paths: [...new Set(duplicates)] });
  if (!commandValid) issues.push({ code: "vitest_command_missing" });
  if (commandValid && !hasSingleWorkerFlag) issues.push({ code: "max_workers_not_one" });
  if (unexpectedArguments.length > 0) issues.push({ code: "unexpected_vitest_argument", arguments: unexpectedArguments });
  if (!connectionConfigured) issues.push({ code: "postgres_test_url_not_configured" });
  if (!singleWorkerConfigured) issues.push({ code: "postgres_max_workers_not_one", actual: maxWorkers ?? null });

  return {
    sourceSuiteCount: sourceSuites.length,
    manifestEntryCount: manifestSuites.length,
    missing,
    extra,
    duplicates: [...new Set(duplicates)],
    unexpectedArguments,
    commandValid,
    singleWorkerConfigured: hasSingleWorkerFlag,
    connectionConfigured,
    singleWorkerConfigured,
    databaseConnectionAttempted: false,
    issues,
  };
}

export function inspectPostgresIntegrationManifest(root = repoRoot) {
  const absoluteSourceRoot = join(root, "apps", "ai-gateway-service", "src");
  const absoluteWorkflowPath = join(root, ".github", "workflows", "ci.yml");
  const sourceSuites = collectIntegrationTests(absoluteSourceRoot);
  const workflow = parse(readFileSync(absoluteWorkflowPath, "utf8"));
  const steps = workflow.jobs?.quality?.steps ?? [];
  const integrationStep = steps.find((step) => step.name === integrationStepName);
  if (!integrationStep) {
    return {
      sourceSuiteCount: sourceSuites.length,
      manifestEntryCount: 0,
      missing: sourceSuites,
      extra: [],
      duplicates: [],
      commandValid: false,
      singleWorkerConfigured: false,
      connectionConfigured: false,
      databaseConnectionAttempted: false,
      issues: [{ code: "integration_step_missing", step: integrationStepName }],
    };
  }
  return comparePostgresIntegrationSuites(
    sourceSuites,
    integrationStep.run ?? "",
    integrationStep.env?.AI_GATEWAY_TEST_POSTGRES_URL,
    integrationStep.env?.AI_GATEWAY_TEST_MAX_WORKERS,
  );
}

function main() {
  const report = inspectPostgresIntegrationManifest();
  if (report.issues.length > 0) {
    console.error(JSON.stringify(report, null, 2));
    process.exitCode = 1;
    return;
  }
  console.log(`PostgreSQL integration manifest: ${report.sourceSuiteCount}/${report.sourceSuiteCount} source suites listed in CI; static check only (no database connection attempted).`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
