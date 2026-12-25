import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { assertDependencyReleaseGate } from "./dependency-vulnerability-gate.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { parse: parseYaml } = createRequire(new URL("../apps/ai-gateway-service/package.json", import.meta.url))("yaml");
const outputJson = process.argv.includes("--json");
// The pin is a reviewed decision, not a snapshot: moving it is how a transitive dependency's security
// line is advanced deliberately, and this check is what forces the move to be explicit (both the
// workspace file and the lockfile must agree with this table). brace-expansion moved 5.0.9 -> 5.0.12
// because 5.0.9 carries GHSA-6j4f-fj2g-mc7p / GHSA-qhr7-859c-m2p7 / GHSA-q2hr-2g5m-vwhr (all three
// fixed at 5.0.12) and the dependency-security job read them as BLOCKED. The 2.x line moved with it.
// vite@8 moved 8.0.16 -> 8.3.3 and hono@4 4.13.7 -> 4.13.13 on 2026-10-21 because OSV published
// GHSA-587h-7wmj-h5pm / GHSA-698v-4r3x-3vcv / GHSA-r825-w8mm-5pxw (launch-editor via vite's chain,
// fixed 8.3.3) and GHSA-5r4p-p66f-jhc7 (hono serveStatic path traversal, fixed 4.13.11); both pins
// clear the advisories while staying older than pnpm's minimum-release-age gate wants.
// hono@4 moved 4.13.13 -> 4.13.16 with the @hono/node-server 2.1.6 fix on 2026-11-13. The online
// pnpm audit found GHSA-fchq-xxfc-3c5m affecting hono <4.13.26 via @modelcontextprotocol/node; 4.13.26
// was published 2026-12-12 and is the patched release. vite@8 moved 8.3.3 -> 8.3.7 on 2026-12-17
// after the release dependency gate read 8.3.3 as blocked.
// Known drift: pnpm-workspace.yaml carries eight newer override pins this table does not yet name
// (glob@13, minimatch@10, @hono/node-server, argparse@1, source-map-js@1, cross-spawn@7, semver@7,
// ws@8) - moves of THOSE pins are not yet forced explicit by this table.
const requiredOverrides = Object.freeze({
  "brace-expansion@2": "2.1.7",
  "brace-expansion@5": "5.0.12",
  "postcss@8": "8.5.26",
  "undici@7": "7.30.1",
  "vite@8": "8.3.7",
  "@xmldom/xmldom@0.8": "0.8.15",
  "hono@4": "4.13.26",
});

function readText(relativePath) {
  return readFileSync(join(repoRoot, relativePath), "utf8");
}

function extractTopLevelMapping(source, key) {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const start = lines.findIndex((line) => line.trim() === `${key}:` && !/^\s/.test(line));
  if (start < 0) return {};

  const values = {};
  for (const line of lines.slice(start + 1)) {
    if (line && !/^\s/.test(line)) break;
    const match = line.match(/^\s{2}([^:#][^:]*):\s*["']?([^"'#\s]+)["']?\s*(?:#.*)?$/);
    if (match) values[match[1].trim().replace(/^["']|["']$/g, "")] = match[2].trim();
  }
  return values;
}

function collectWorkflowPnpmVersions(expectedVersion) {
  const workflowRoot = join(repoRoot, ".github", "workflows");
  const entries = [];
  for (const file of readdirSync(workflowRoot).filter((name) => /\.ya?ml$/i.test(name)).sort()) {
    const source = readFileSync(join(workflowRoot, file), "utf8");
    if (!source.includes("pnpm/action-setup") && !source.includes("corepack prepare pnpm@")) continue;

    const versions = [];
    for (const match of source.matchAll(/pnpm\/action-setup[\s\S]{0,320}?\n\s*version:\s*["']?([0-9]+(?:\.[0-9]+){1,2})/g)) {
      versions.push({ installer: "pnpm/action-setup", version: match[1] });
    }
    for (const match of source.matchAll(/corepack prepare pnpm@([0-9]+(?:\.[0-9]+){1,2})\s+--activate/g)) {
      versions.push({ installer: "corepack", version: match[1] });
    }
    entries.push({
      file: `.github/workflows/${file}`,
      versions,
      aligned: versions.length > 0 && versions.every(({ version }) => version === expectedVersion),
    });
  }
  return entries;
}

const packageJson = JSON.parse(readText("package.json"));
const workspaceOverrides = extractTopLevelMapping(readText("pnpm-workspace.yaml"), "overrides");
const lockOverrides = extractTopLevelMapping(readText("pnpm-lock.yaml"), "overrides");
const packageManagerMatch = String(packageJson.packageManager || "").match(/^pnpm@([0-9]+(?:\.[0-9]+){2})$/);
const pnpmVersion = packageManagerMatch?.[1] || null;
const pnpmMajor = pnpmVersion ? Number(pnpmVersion.split(".")[0]) : null;
const expectedEngineRange = pnpmVersion ? `>=${pnpmVersion} <${pnpmMajor + 1}` : null;
const workflowVersions = pnpmVersion ? collectWorkflowPnpmVersions(pnpmVersion) : [];
const issues = [];
const dockerWorkflowSource = readText(".github/workflows/docker-build-push.yml");
const dockerfileSource = readText("Dockerfile");
const composeSource = readText("docker-compose.yml");
const haProfile = JSON.parse(readText("deploy/compose.release.ha.json"));
try {
  assertDependencyReleaseGate({ securityWorkflow: parseYaml(readText(".github/workflows/security-scan.yml")),
    dockerWorkflow: parseYaml(dockerWorkflowSource) });
} catch (error) {
  issues.push({ code: "dependency_release_gate_missing", reason: error.message });
}

if (!pnpmVersion) {
  issues.push({ code: "package_manager_not_exact", expected: "pnpm@<major>.<minor>.<patch>" });
}
if (expectedEngineRange && packageJson.engines?.pnpm !== expectedEngineRange) {
  issues.push({
    code: "package_manager_engine_mismatch",
    expected: expectedEngineRange,
    actual: packageJson.engines?.pnpm || null,
  });
}
if (Object.hasOwn(packageJson, "pnpm")) {
  issues.push({ code: "package_json_pnpm_config_duplicate", authority: "pnpm-workspace.yaml" });
}
for (const [selector, expectedVersion] of Object.entries(requiredOverrides)) {
  const workspaceVersion = workspaceOverrides[selector] || null;
  const lockVersion = lockOverrides[selector] || null;
  if (workspaceVersion !== expectedVersion) {
    issues.push({ code: "workspace_override_missing_or_changed", selector, expectedVersion, actual: workspaceVersion });
  }
  if (lockVersion !== expectedVersion) {
    issues.push({ code: "lockfile_override_missing_or_changed", selector, expectedVersion, actual: lockVersion });
  }
}
for (const workflow of workflowVersions) {
  if (!workflow.aligned) {
    issues.push({
      code: "workflow_pnpm_version_mismatch",
      file: workflow.file,
      expectedVersion: pnpmVersion,
      actualVersions: workflow.versions,
    });
  }
}

const dockerReleaseChecks = {
  qemuActionPinned: /uses:\s*docker\/setup-qemu-action@[a-f0-9]{40}\b/.test(dockerWorkflowSource),
  gatewayTargetExplicit: /target:\s*gateway\b/.test(dockerWorkflowSource),
  mcpTargetExplicit: /target:\s*mcp\b/.test(dockerWorkflowSource),
  multiArchitectureBuilds: (dockerWorkflowSource.match(/platforms:\s*linux\/amd64,linux\/arm64/g) ?? []).length >= 2,
  sbomAttestations: (dockerWorkflowSource.match(/sbom:\s*true/g) ?? []).length >= 2,
  provenanceAttestations: (dockerWorkflowSource.match(/provenance:\s*mode=max/g) ?? []).length >= 2,
  publishedManifestVerification:
    dockerWorkflowSource.includes('grep -q "linux/amd64"')
    && dockerWorkflowSource.includes('grep -q "linux/arm64"'),
  rootWorkspaceGate: /- name:\s*Workspace check[\s\S]{0,120}?run:\s*pnpm check\b/.test(dockerWorkflowSource),
  noBestEffortArmRelease: !/Build and push arm64[\s\S]{0,120}?continue-on-error:\s*true/.test(dockerWorkflowSource),
  runtimeRootNotWritable: !/chown\s+node:node\s+\/app\s*(?:\n|$)/.test(dockerfileSource),
  explicitRuntimeVolumes:
    dockerfileSource.includes('VOLUME ["/app/.data", "/app/apps/ai-gateway-service/.data"]'),
  composeReadOnlyRoot: /\n\s+read_only:\s*true\b/.test(composeSource),
  composeDropsCapabilities: /\n\s+cap_drop:\s*\n\s+- ALL\b/.test(composeSource),
  composeNoNewPrivileges: /\n\s+security_opt:\s*\n\s+- no-new-privileges:true\b/.test(composeSource),
  composeBoundedTmpfs: composeSource.includes("/tmp:rw,noexec,nosuid,size=64m"),
  smokeExercisesReadOnlyRuntime:
    (dockerWorkflowSource.match(/--read-only/g) ?? []).length >= 2
    && dockerWorkflowSource.includes("--tmpfs /tmp:rw,noexec,nosuid,size=64m"),
  node24ArtifactUploader:
    (dockerWorkflowSource.match(/actions\/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9/g) ?? []).length >= 2,
};

const haServices = haProfile.services ?? {};
const haGatewayNames = ["ai-gateway-a", "ai-gateway-b"];
const haGatewayServices = haGatewayNames.map((name) => haServices[name]);
const haPostgresStoreVariables = [
  "AI_GATEWAY_IDEMPOTENCY_POSTGRES_URL",
  "AI_GATEWAY_USAGE_LEDGER_POSTGRES_URL",
  "AI_GATEWAY_RATE_LIMIT_POSTGRES_URL",
  "AI_GATEWAY_PROVIDER_DISPATCH_POSTGRES_URL",
];
const haGatewayVolumeSources = haGatewayNames.flatMap((name) => {
  const volumes = haServices[name]?.volumes;
  return Array.isArray(volumes)
    ? volumes.map((volume) => typeof volume === "string" ? volume.split(":", 1)[0] : "")
    : [];
});
const haReleaseChecks = {
  expectedServices: Object.keys(haServices).sort().join(",") === "ai-gateway-a,ai-gateway-b,nginx,postgres",
  twoExplicitGatewayReplicas: haGatewayServices.every((service) => service?.deploy?.replicas === 1),
  separateReplicaDataVolumes: haGatewayVolumeSources.length === 4
    && haGatewayVolumeSources.every(Boolean)
    && new Set(haGatewayVolumeSources).size === 4,
  bothGatewaysUseHealthyPostgres: haGatewayServices.every(
    (service) => service?.depends_on?.postgres?.condition === "service_healthy",
  ),
  postgresStateStoresConfigured: haGatewayServices.every((service) =>
    haPostgresStoreVariables.every((name) =>
      typeof service?.environment?.[name] === "string"
      && service.environment[name].includes("@postgres:5432/"))),
  postgresHasNoPublishedPort: !haServices.postgres?.ports,
  postgresHealthcheckUsesPgIsReady: Array.isArray(haServices.postgres?.healthcheck?.test)
    && haServices.postgres.healthcheck.test.join(" ").includes("pg_isready"),
  gatewayHasNoPublishedPorts: haGatewayServices.every((service) => !service?.ports),
  nginxDependsOnBothGateways: Object.keys(haServices.nginx?.depends_on ?? {}).sort().join(",")
    === "ai-gateway-a,ai-gateway-b",
  nginxPublishesOnlyLoopback: Array.isArray(haServices.nginx?.ports)
    && haServices.nginx.ports.length === 1
    && haServices.nginx.ports[0].startsWith("127.0.0.1:"),
  multiInstanceModeEnabled: haGatewayServices.every(
    (service) => service?.environment?.AI_GATEWAY_MULTI_INSTANCE === "true",
  ),
  authenticatedFakeDefaults: haGatewayServices.every((service) =>
    service?.environment?.PME_ENTERPRISE_AUTH_ENABLED === "true"
    && service.environment.AI_GATEWAY_PROVIDER_MODE === "${UAI_GATEWAY_PROVIDER_MODE:-fake}"
    && service.environment.AI_GATEWAY_REAL_PROVIDER_ENABLED === "${UAI_GATEWAY_REAL_PROVIDER_ENABLED:-false}"),
  allImagesRequireDigests: [haServices.postgres, ...haGatewayServices, haServices.nginx].every(
    (service) => typeof service?.image === "string" && /@sha256(?:[:\s]|$)/u.test(service.image),
  ),
  expectedNonRootUsers: haServices.postgres?.user === "postgres"
    && haGatewayServices.every((service) => service?.user === "node")
    && haServices.nginx?.user === "nginx",
  containersUseHardenedDefaults: Object.values(haServices).every((service) =>
    typeof service?.user === "string"
    && service.init === true
    && service.read_only === true
    && service.cap_drop?.includes("ALL")
    && service.security_opt?.includes("no-new-privileges:true")),
};
for (const [check, passed] of Object.entries(haReleaseChecks)) {
  if (!passed) issues.push({ code: "ha_release_profile_check_failed", check });
}

for (const [check, passed] of Object.entries(dockerReleaseChecks)) {
  if (!passed) issues.push({ code: "docker_release_supply_chain_check_failed", check });
}

const result = {
  ok: issues.length === 0,
  packageManager: packageJson.packageManager || null,
  pnpmEngine: packageJson.engines?.pnpm || null,
  overrideAuthority: "pnpm-workspace.yaml",
  requiredOverrides,
  workspaceOverrides,
  lockOverrides,
  workflowVersions,
  dockerReleaseChecks,
  haReleaseChecks,
  issues,
};

if (outputJson) {
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} else if (result.ok) {
  process.stdout.write(
    `Supply-chain config passed: ${packageJson.packageManager}, ${Object.keys(requiredOverrides).length} overrides, ${workflowVersions.length} workflows aligned, HA profile structure verified.\n`,
  );
} else {
  process.stderr.write(`Supply-chain config failed:\n${JSON.stringify(result, null, 2)}\n`);
}

if (!result.ok) process.exitCode = 1;
